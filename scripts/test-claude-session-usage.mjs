#!/usr/bin/env node
// usage today (RPL-141) 테스트. 모든 입력은 scripts/fixtures/claude-session-usage 의 합성 fixture 이고
// 시각 placeholder 는 이 실행의 로컬 "오늘"을 기준으로 채운다. HOME 과 root 는 임시 디렉터리다.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  analyzeMainWakeText,
  claudeSessionUsageF1Block,
  collectClaudeUsage,
  parseClaudeSessionJsonl,
  renderUsageText,
  runUsageCommand,
  SESSION_USAGE_SCHEMA,
  summarizeUsage,
  todayWindow,
  USAGE_SCHEMA,
} from "./lib/claude-session-usage.mjs";

const scriptsDir = path.dirname(fileURLToPath(import.meta.url));
const fixtureDir = path.join(scriptsDir, "fixtures", "claude-session-usage");
const cli = path.join(scriptsDir, "oh-my-ai.mjs");
const SECRET_MARKER = "SYNTH_SECRET_PROMPT_MARKER";
const TOOL_MARKER = "SYNTH_TOOL";

const now = new Date();
const window = todayWindow(now);
const HOUR = 3600e3;
const placeholders = {
  __TODAY_10__: new Date(window.startMs + 10 * HOUR).toISOString(),
  __TODAY_11__: new Date(window.startMs + 11 * HOUR).toISOString(),
  __TODAY_13__: new Date(window.startMs + 13 * HOUR).toISOString(),
  __YESTERDAY_10__: new Date(window.startMs - 14 * HOUR).toISOString(),
};

function fill(text) {
  let out = text;
  for (const [key, value] of Object.entries(placeholders)) out = out.split(key).join(value);
  return out;
}

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "usage-today-test-")));
const home = path.join(root, "home");
const projects = path.join(root, "projects", "synth-slug");
fs.mkdirSync(projects, { recursive: true });
fs.mkdirSync(home, { recursive: true });
for (const name of ["session-a.jsonl", "session-b.jsonl"]) {
  fs.writeFileSync(path.join(projects, name), fill(fs.readFileSync(path.join(fixtureDir, name), "utf8")));
}
// jsonl 이 아닌 파일은 무시돼야 한다.
fs.writeFileSync(path.join(projects, "notes.txt"), `{"type":"assistant"}\n`);

const results = [];
function check(name, fn) {
  try {
    fn();
    results.push({ name, ok: true });
  } catch (error) {
    results.push({ name, ok: false, error });
  }
}

const textA = fill(fs.readFileSync(path.join(fixtureDir, "session-a.jsonl"), "utf8"));
const parsedA = parseClaudeSessionJsonl(textA, { file: "ignored-for-output" });

check("parse: 같은 requestId 중복 행은 한 번만 센다", () => {
  assert.equal(parsedA.stats.requestsSeen, 5);
  assert.equal(parsedA.stats.duplicateRowsRemoved, 1);
  assert.equal(parsedA.records.length, 4);
  assert.equal(parsedA.records.filter((r) => r.identity.requestId === "req-1").length, 1);
});

check("parse: 없거나 정수가 아닌 값은 0이 아니라 null", () => {
  const r2 = parsedA.records.find((r) => r.identity.requestId === "req-2");
  assert.equal(r2.identity.model, null);
  assert.equal(r2.usage.thinking, null);
  assert.equal(r2.usage.cacheWrite1h, null);
  assert.equal(r2.usage.cacheWrite5m, null);
  assert.equal(r2.usage.cacheRead, 40);
  const r3 = parsedA.records.find((r) => r.identity.requestId === "req-3");
  assert.equal(r3.usage.input, null, "문자열 토큰 값은 null");
  assert.equal(r3.usage.output, 5);
});

check("parse: 깨진 줄은 건너뛰고 malformedLines 로 센다", () => {
  assert.equal(parsedA.stats.malformedLines, 1);
  assert.equal(parsedA.stats.linesRead, 7);
});

check("parse: 허용 목록 밖 원문(content, prompt, tool 이름)은 record 에 없다", () => {
  const serialized = JSON.stringify(parsedA.records);
  assert.equal(serialized.includes(SECRET_MARKER), false);
  assert.equal(serialized.includes(TOOL_MARKER), false);
  assert.equal(serialized.includes(projects), false, "파일 경로는 record 에 없다");
  for (const record of parsedA.records) {
    assert.deepEqual(Object.keys(record).sort(), ["accuracy", "identity", "scope", "source", "usage"]);
    assert.equal(record.source.surface, "UNKNOWN");
    assert.equal(record.source.collector, "jsonl");
  }
});

check("collect: 파일 간 중복 제거, jsonl 이 아닌 파일 무시, coverage 집계", () => {
  const { records, coverage } = collectClaudeUsage({ root: path.join(root, "projects"), window });
  assert.equal(coverage.rootFound, true);
  assert.equal(coverage.files, 2);
  assert.equal(coverage.linesRead, 10);
  assert.equal(coverage.malformedLines, 1);
  assert.equal(coverage.requestsSeen, 7);
  assert.equal(coverage.requestsDeduped, 5);
  assert.equal(coverage.duplicateRowsRemoved, 2);
  assert.equal(coverage.unkeyedRows, 1);
  assert.deepEqual(coverage.sourcesMissing, ["codex", "claude-otel"]);
  assert.equal(records.length, 5);
});

check("summary: 오늘 구간만 합산하고 미확인은 별도 건수로 센다", () => {
  const { records, coverage } = collectClaudeUsage({ root: path.join(root, "projects"), window });
  const s = summarizeUsage(records, { window, coverage });
  assert.equal(s.schema, USAGE_SCHEMA);
  assert.equal(s.totals.requests, 3);
  assert.equal(s.totals.tokens.input, 127);
  assert.equal(s.totals.tokens.output, 63);
  assert.equal(s.totals.tokens.thinking, 25);
  assert.equal(s.totals.unknown.thinking, 1);
  assert.equal(s.totals.tokens.cacheRead, 1040);
  assert.equal(s.totals.tokens.cacheWrite1h, 0);
  assert.equal(s.totals.unknown.cacheWrite1h, 1);
  assert.equal(s.totals.tokens.cacheWrite5m, 300);
  assert.equal(s.totals.unknown.cacheWrite5m, 1);
  assert.equal(s.excluded.outsideWindow, 1);
  assert.equal(s.excluded.noTimestamp, 1);
  assert.equal(s.scope.partial, true);
  assert.equal(s.groups, null);
});

check("summary: 미확인만 있는 필드의 합계는 0이 아니라 null", () => {
  const onlyUnknown = parsedA.records.filter((r) => r.identity.requestId === "req-2");
  const s = summarizeUsage(onlyUnknown, { window });
  assert.equal(s.totals.tokens.thinking, null);
  assert.equal(s.totals.tokens.cacheWrite1h, null);
});

check("group-by model: 모델별로 나뉘고 모델 없는 행은 UNKNOWN", () => {
  const { records, coverage } = collectClaudeUsage({ root: path.join(root, "projects"), window });
  const s = summarizeUsage(records, { groupBy: "model", window, coverage });
  assert.deepEqual(s.groups.map((g) => g.model), ["UNKNOWN", "claude-synth-a", "claude-synth-b"]);
  const a = s.groups.find((g) => g.model === "claude-synth-a");
  assert.equal(a.requests, 1);
  assert.equal(a.tokens.input, 100);
  assert.equal(a.tokens.cacheWrite5m, 300);
  const b = s.groups.find((g) => g.model === "claude-synth-b");
  assert.equal(b.tokens.thinking, 5);
});

check("text: 부분 합계 문구가 반드시 포함되고 원문은 없다", () => {
  const { records, coverage } = collectClaudeUsage({ root: path.join(root, "projects"), window });
  const text = renderUsageText(summarizeUsage(records, { groupBy: "model", window, coverage }));
  assert.ok(text.includes("부분 합계: Claude JSONL만, Codex 미포함"));
  assert.ok(text.includes("모델 claude-synth-a"));
  assert.equal(text.includes(SECRET_MARKER), false);
});

check("CLI --json: 형태·부분 표시·원문 미포함", () => {
  const run = spawnSync(process.execPath, [cli, "usage", "today", "--root", path.join(root, "projects"), "--json"], {
    env: { PATH: process.env.PATH, HOME: home },
    encoding: "utf8",
  });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout.includes(SECRET_MARKER), false);
  assert.equal(run.stdout.includes(projects), false);
  const json = JSON.parse(run.stdout);
  assert.equal(json.schema, USAGE_SCHEMA);
  assert.equal(json.scope.partial, true);
  assert.deepEqual(json.scope.sourcesMissing, ["codex", "claude-otel"]);
  assert.equal(json.totals.requests, 3);
  assert.equal(json.groups, null);
  assert.equal(json.records.length, 3);
  assert.ok(json.coverage && json.coverage.requestsDeduped === 5);
});

check("CLI text: --group-by model 과 부분 합계 줄", () => {
  const run = spawnSync(process.execPath, [cli, "usage", "today", "--group-by", "model", "--root", path.join(root, "projects")], {
    env: { PATH: process.env.PATH, HOME: home },
    encoding: "utf8",
  });
  assert.equal(run.status, 0, run.stderr);
  assert.ok(run.stdout.includes("부분 합계: Claude JSONL만, Codex 미포함"));
  assert.ok(run.stdout.includes("모델 UNKNOWN"));
  assert.ok(run.stdout.includes("모델 claude-synth-b"));
});

check("CLI: 기본 root 는 HOME 아래 .claude/projects 이고, 없으면 오류 없이 0건", () => {
  const run = spawnSync(process.execPath, [cli, "usage", "today"], {
    env: { PATH: process.env.PATH, HOME: home },
    encoding: "utf8",
  });
  assert.equal(run.status, 0, run.stderr);
  assert.ok(run.stdout.includes("찾지 못했습니다"));
});

check("CLI: 잘못된 인자는 종료 코드 2", () => {
  const cases = [
    ["usage"],
    ["usage", "week"],
    ["usage", "today", "--bogus"],
    ["usage", "today", "--group-by", "tool"],
    ["usage", "today", "--group-by"],
    ["usage", "today", "--root"],
    ["usage", "today", "--json", "--json"],
  ];
  for (const argv of cases) {
    const run = spawnSync(process.execPath, [cli, ...argv], { env: { PATH: process.env.PATH, HOME: home }, encoding: "utf8" });
    assert.equal(run.status, 2, `exit for ${argv.join(" ")}`);
    assert.ok(run.stderr.includes("usage: oh-my-ai usage today"), `usage line for ${argv.join(" ")}`);
  }
});

check("runUsageCommand: 인자 오류는 stdout 없이 2", () => {
  let out = "";
  let err = "";
  const code = runUsageCommand(["today", "--nope"], {
    env: { HOME: home },
    now,
    stdout: { write: (s) => { out += s; } },
    stderr: { write: (s) => { err += s; } },
  });
  assert.equal(code, 2);
  assert.equal(out, "");
  assert.ok(err.includes("unknown argument"));
});

check("CLI --json 을 실제 파이프로 보내도 64KB 넘는 출력이 잘리지 않는다", () => {
  const bigRoot = path.join(root, "big", "projects", "synth-big");
  fs.mkdirSync(bigRoot, { recursive: true });
  const rows = [];
  for (let i = 0; i < 600; i += 1) {
    rows.push(JSON.stringify({
      type: "assistant",
      sessionId: "synth-big-session",
      requestId: `big-req-${i}`,
      timestamp: new Date(window.startMs + 9 * HOUR + i * 1000).toISOString(),
      message: { id: `big-msg-${i}`, model: "claude-synth-big", usage: { input_tokens: i, output_tokens: 1 } },
    }));
  }
  fs.writeFileSync(path.join(bigRoot, "big.jsonl"), `${rows.join("\n")}\n`);
  const q = (s) => `'${s.replaceAll("'", "'\\''")}'`;
  const command = `${q(process.execPath)} ${q(cli)} usage today --json --root ${q(path.join(root, "big", "projects"))} | cat`;
  const run = spawnSync("sh", ["-c", command], { env: { PATH: process.env.PATH, HOME: home }, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
  assert.equal(run.status, 0, run.stderr);
  assert.ok(Buffer.byteLength(run.stdout) > 64 * 1024, `output ${Buffer.byteLength(run.stdout)} bytes should exceed 64KB`);
  const json = JSON.parse(run.stdout);
  assert.equal(json.totals.requests, 600);
  assert.equal(json.records.length, 600);
});

check("0건: 토큰 합계는 UNKNOWN 이 아니라 0이고 기록 없음을 밝힌다", () => {
  const emptyRoot = path.join(root, "empty", "projects", "synth-empty");
  fs.mkdirSync(emptyRoot, { recursive: true });
  fs.writeFileSync(path.join(emptyRoot, "empty.jsonl"), `${JSON.stringify({ type: "user", timestamp: placeholders.__TODAY_10__ })}\n`);
  const emptyBase = path.join(root, "empty", "projects");
  const { records, coverage } = collectClaudeUsage({ root: emptyBase, window });
  const s = summarizeUsage(records, { groupBy: "model", window, coverage });
  assert.equal(s.totals.requests, 0);
  for (const field of ["input", "output", "thinking", "cacheRead", "cacheWrite1h", "cacheWrite5m"]) {
    assert.equal(s.totals.tokens[field], 0, field);
    assert.equal(s.totals.unknown[field], 0, field);
  }
  const text = renderUsageText(s);
  assert.ok(text.includes("오늘 기록된 요청이 없습니다."));
  assert.equal(text.includes("UNKNOWN"), false);
});

// --group-by agent: 합성 fixture(agents/)만 쓴다. 기존 projects 트리와 섞이지 않도록 별도 root 를 쓴다.
// 기대값: main 2건(입력 30) / synth-reviewer 3건(입력 600, 에이전트 2명) / UNKNOWN 2건(입력 900, 에이전트 2명: 메타 없음 1 + 잘못된 agentType 1).
const agentRoot = path.join(root, "agents-root", "projects", "synth-agents");
const copyTree = (from, to) => {
  fs.mkdirSync(to, { recursive: true });
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    const src = path.join(from, entry.name);
    const dst = path.join(to, entry.name);
    if (entry.isDirectory()) copyTree(src, dst);
    else if (entry.name.endsWith(".jsonl")) fs.writeFileSync(dst, fill(fs.readFileSync(src, "utf8")));
    else fs.copyFileSync(src, dst);
  }
};
copyTree(path.join(fixtureDir, "agents"), agentRoot);

check("agent: 메인은 main, 같은 타입 두 에이전트는 한 그룹으로 합산", () => {
  const { records, coverage } = collectClaudeUsage({ root: path.join(root, "agents-root", "projects"), window });
  const s = summarizeUsage(records, { groupBy: "agent", window, coverage });
  assert.equal(s.groupBy, "agent");
  assert.deepEqual(s.groups.map((g) => g.agentType), ["main", "synth-reviewer", "UNKNOWN"]);
  const main = s.groups[0];
  assert.equal(main.requests, 2);
  assert.equal(main.tokens.input, 30);
  assert.equal(main.distinctAgents, null);
  const reviewer = s.groups[1];
  assert.equal(reviewer.requests, 3);
  assert.equal(reviewer.tokens.input, 600);
  assert.equal(reviewer.tokens.output, 60);
  assert.equal(reviewer.distinctAgents, 2);
  const unknown = s.groups[2];
  assert.equal(unknown.requests, 2);
  assert.equal(unknown.tokens.input, 900);
  assert.equal(unknown.distinctAgents, 2, "메타 없음 1명 + 잘못된 agentType 1명");
  assert.equal(s.totals.requests, 7);
  assert.equal(s.totals.tokens.input, 1530);
});

check("agent: meta 건수는 읽음 2 · 없음 1 · 잘못됨 1 로 센다", () => {
  const { coverage } = collectClaudeUsage({ root: path.join(root, "agents-root", "projects"), window });
  assert.deepEqual(coverage.agentMeta, { read: 2, missing: 1, invalid: 1 });
});

check("agent: 텍스트 라벨은 agentType 과 에이전트 개수, UNKNOWN 은 따로 설명", () => {
  const { records, coverage } = collectClaudeUsage({ root: path.join(root, "agents-root", "projects"), window });
  const text = renderUsageText(summarizeUsage(records, { groupBy: "agent", window, coverage }));
  assert.ok(text.includes("synth-reviewer (에이전트 2개)"), text);
  assert.ok(text.includes("UNKNOWN (에이전트 2개)"), text);
  assert.ok(text.includes("\nmain\n"), text);
  assert.ok(text.includes("하위 에이전트 meta.json: 읽음 2 · 없음 1 · 잘못됨 1"));
});

check("agent CLI: 텍스트·--json 어디에도 description 과 잘못된 agentType 값이 없다", () => {
  const agentProjects = path.join(root, "agents-root", "projects");
  const text = spawnSync(process.execPath, [cli, "usage", "today", "--group-by", "agent", "--root", agentProjects], {
    env: { PATH: process.env.PATH, HOME: home },
    encoding: "utf8",
  });
  assert.equal(text.status, 0, text.stderr);
  const json = spawnSync(process.execPath, [cli, "usage", "today", "--group-by", "agent", "--json", "--root", agentProjects], {
    env: { PATH: process.env.PATH, HOME: home },
    encoding: "utf8",
  });
  assert.equal(json.status, 0, json.stderr);
  for (const out of [text.stdout, json.stdout]) {
    assert.equal(out.includes("SYNTH_SECRET_DESC"), false, "meta description must not leak");
    assert.equal(out.includes("SYNTH_SECRET_PROMPT_MARKER"), false);
    assert.equal(out.includes("../synth-bad"), false, "invalid agentType must not leak");
    assert.equal(out.includes(agentRoot), false, "file path must not leak");
  }
  const parsed = JSON.parse(json.stdout);
  assert.equal(parsed.groupBy, "agent");
  assert.equal(parsed.groups.find((g) => g.agentType === "synth-reviewer").distinctAgents, 2);
  assert.equal(JSON.stringify(parsed).includes('"description"'), false);
});

check("group-by: model 은 그대로 동작하고 agent 와 한 번에 둘 다 받지 않는다", () => {
  const model = spawnSync(process.execPath, [cli, "usage", "today", "--group-by", "model", "--root", path.join(root, "projects")], {
    env: { PATH: process.env.PATH, HOME: home },
    encoding: "utf8",
  });
  assert.equal(model.status, 0, model.stderr);
  assert.ok(model.stdout.includes("모델 claude-synth-a"));
  const twice = spawnSync(process.execPath, [cli, "usage", "today", "--group-by", "agent", "--group-by", "model"], {
    env: { PATH: process.env.PATH, HOME: home },
    encoding: "utf8",
  });
  assert.equal(twice.status, 2);
  const bogus = spawnSync(process.execPath, [cli, "usage", "today", "--group-by", "tool"], {
    env: { PATH: process.env.PATH, HOME: home },
    encoding: "utf8",
  });
  assert.equal(bogus.status, 2);
  assert.ok(bogus.stderr.includes('"model" or "agent"'));
});

// usage session (RPL-141): 세션 하나(메인 + 하위 에이전트) 전체 기간, --f1 블록.
// 기대값(합성 fixture synth-session-c): 요청 7건 · 입력 1,530 · 출력 161 · 캐시 읽기/쓰기 UNKNOWN(필드 없음).
// 역할: main 2건(출력 11) / synth-reviewer 3건(에이전트 2명, 출력 60) / UNKNOWN 2건(메타 없음 1 + 잘못됨 1, 출력 90).
const sessionRoot = path.join(root, "session-root", "projects");
copyTree(path.join(fixtureDir, "agents"), path.join(sessionRoot, "synth-agents"));
const sessionHome = path.join(root, "session-home");
fs.mkdirSync(sessionHome, { recursive: true });
const runSession = (argv, env = {}) => spawnSync(process.execPath, [cli, "usage", "session", ...argv], {
  env: { PATH: process.env.PATH, HOME: sessionHome, ...env },
  encoding: "utf8",
});
const EXPECTED_BLOCK = [
  "사용량 (Claude 세션 기록 관측값, 공식 청구 아님 · 비용 UNKNOWN)",
  "- 합계: 요청 7건 · 입력 1,530 · 출력 161 · 캐시 읽기 UNKNOWN · 캐시 쓰기 UNKNOWN",
  "- 역할별: main 2건 출력 11 / synth-reviewer(에이전트 2개) 3건 출력 60 / UNKNOWN 2건 출력 90",
  "- 모델별: claude-synth-a 7건 출력 161",
  "- 깨어난 원인별(main): 원인 미확인 1번·요청 2건·캐시 읽기 UNKNOWN",
  "- 범위: 이 세션만 · Codex·다른 세션 미포함 · 추론 토큰은 출력과 겹칠 수 있어 별도",
].join("\n") + "\n";

check("usage session --f1: 합계·역할·모델·범위 줄과 UNKNOWN, 정확한 블록", () => {
  const run = runSession(["--session", "synth-session-c", "--f1", "--root", sessionRoot]);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout, EXPECTED_BLOCK);
});

check("usage session --f1: 프롬프트·description·agentType 원문·경로·세션 id 가 출력에 없다", () => {
  const run = runSession(["--session", "synth-session-c", "--f1", "--root", sessionRoot]);
  for (const bad of [SECRET_MARKER, "SYNTH_SECRET_DESC", "agent one", "../synth-bad", "synth-slug", "synth-agents", ".jsonl", "/root", "projects", "synth-session-c"]) {
    assert.equal(run.stdout.includes(bad), false, `leak: ${bad}`);
  }
});

check("usage session --json: 스키마·세션 모델별 묶음, 텍스트에 원문 없음", () => {
  const run = runSession(["--session", "synth-session-c", "--json", "--root", sessionRoot]);
  assert.equal(run.status, 0, run.stderr);
  const json = JSON.parse(run.stdout);
  assert.equal(json.schema, SESSION_USAGE_SCHEMA);
  assert.equal(json.totals.requests, 7);
  assert.equal(json.byModel[0].model, "claude-synth-a");
  assert.equal(run.stdout.includes("SYNTH_SECRET_DESC"), false);
  assert.equal(run.stdout.includes("synth-session-c"), false, "--json 출력에 세션 id 문자열 없음");
});

check("usage session 기본: 세션 id 머리줄 뒤에 같은 블록", () => {
  const run = runSession(["--root", sessionRoot]);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout, `세션 기준 (메인 + 하위 에이전트)\n${EXPECTED_BLOCK}`);
  assert.equal(run.stdout.includes("synth-session-c"), false, "기본 텍스트에 세션 id 없음");
});

check("usage session 기본 세션: 가장 최근 수정된 메인 세션을 고른다", () => {
  const defaultRoot = path.join(root, "default-root", "projects");
  const oldDir = path.join(defaultRoot, "slug-old");
  const newDir = path.join(defaultRoot, "slug-new");
  fs.mkdirSync(oldDir, { recursive: true });
  fs.mkdirSync(newDir, { recursive: true });
  const row = (sid, input) => `{"type":"assistant","sessionId":"${sid}","requestId":"r-${input}","timestamp":"${new Date(window.startMs).toISOString()}","message":{"id":"m-${input}","model":"claude-synth-d","usage":{"input_tokens":${input},"output_tokens":1}}}\n`;
  const oldFile = path.join(oldDir, "sess-old.jsonl");
  const newFile = path.join(newDir, "sess-new.jsonl");
  fs.writeFileSync(oldFile, row("sess-old", 111));
  fs.writeFileSync(newFile, row("sess-new", 222));
  const hourAgo = (Date.now() - 3600e3) / 1000;
  fs.utimesSync(oldFile, hourAgo, hourAgo);
  fs.utimesSync(newFile, Date.now() / 1000, Date.now() / 1000);
  const run = runSession(["--root", defaultRoot, "--json"]);
  assert.equal(run.status, 0, run.stderr);
  const json = JSON.parse(run.stdout);
  assert.equal(json.totals.tokens.input, 222);
  assert.ok(json.records.every((r) => r.scope.sessionId === null), "세션 id 는 출력 records 에서 제거");
  const text = runSession(["--root", defaultRoot]);
  assert.ok(text.stdout.startsWith("세션 기준 (메인 + 하위 에이전트)\n"));
  assert.equal(text.stdout.includes("sess-new"), false, "기본 텍스트에 세션 id 없음");
  assert.equal(json.records.some((r) => r.scope.sessionId !== null), false, "--json records 에 세션 id 없음");
  assert.equal(run.stdout.includes("sess-new"), false, "--json 출력에 세션 id 문자열 없음");
});

check("usage session: 잘못된 세션 id·인자는 종료 코드 2, stdout 없음", () => {
  const cases = [
    ["--session", "../x"],
    ["--session", "a".repeat(65)],
    ["--session", ""],
    ["--session", "bad_id"],
    ["--session", "a b"],
    ["--session", "--f1"],
    ["--session"],
    ["--session", "ok-1", "--session", "ok-2"],
    ["--f1", "--json"],
    ["--bogus"],
    ["--root"],
  ];
  for (const argv of cases) {
    const run = runSession([...argv, "--root", sessionRoot]);
    assert.equal(run.status, 2, `exit for ${JSON.stringify(argv)}`);
    assert.equal(run.stdout, "", `stdout for ${JSON.stringify(argv)}`);
    assert.ok(run.stderr.includes("usage: oh-my-ai usage session"), `usage line for ${JSON.stringify(argv)}`);
  }
});

check("usage session: 없는 세션·기록 없는 root 는 종료 코드 1", () => {
  const missing = runSession(["--session", "no-such-session", "--f1", "--root", sessionRoot]);
  assert.equal(missing.status, 1);
  assert.equal(missing.stdout, "");
  const empty = runSession(["--f1", "--root", path.join(root, "nothing-here")]);
  assert.equal(empty.status, 1);
  assert.ok(empty.stderr.includes("찾지 못했습니다"));
});

check("claudeSessionUsageF1Block: 0건 세션은 0을 쓰고 기록 없음을 밝힌다", () => {
  const block = claudeSessionUsageF1Block(summarizeUsage([], { groupBy: "agent" }));
  assert.ok(block.includes("- 합계: 요청 0건 · 입력 0 · 출력 0 · 캐시 읽기 0 · 캐시 쓰기 0"));
  assert.ok(block.includes("- 역할별: 기록 없음"));
  assert.ok(block.includes("- 모델별: 기록 없음"));
  // 첫 줄 헤더의 "비용 UNKNOWN" 은 고정 문구이므로 값 줄만 검사한다.
  assert.equal(block.split("\n").slice(1).join("\n").includes("UNKNOWN"), false);
});

check("claudeSessionUsageF1Block: 일부 행만 값이 없으면 부분 합계로 표시하고 0으로 넣지 않는다", () => {
  const text = [
    '{"type":"assistant","requestId":"r1","message":{"id":"m1","model":"claude-synth-x","usage":{"input_tokens":3,"output_tokens":5,"cache_read_input_tokens":2,"cache_creation":{"ephemeral_1h_input_tokens":1,"ephemeral_5m_input_tokens":4}}}}',
    '{"type":"assistant","requestId":"r2","message":{"id":"m2","model":"claude-synth-x","usage":{"input_tokens":7}}}',
  ].join("\n");
  const { records } = parseClaudeSessionJsonl(text);
  const block = claudeSessionUsageF1Block(summarizeUsage(records, { groupBy: "agent" }));
  assert.ok(block.includes("- 합계: 요청 2건 · 입력 10 · 출력 5 (미확인 1건 제외) · 캐시 읽기 2 (미확인 1건 제외) · 캐시 쓰기 5 (미확인 1건 제외)"), block);
  assert.ok(block.includes("- 역할별: main 2건 출력 5 (미확인 1건 제외)"), block);
  assert.ok(block.includes("- 모델별: claude-synth-x 2건 출력 5 (미확인 1건 제외)"), block);
  assert.equal(block.includes("출력 0"), false);
});

// ---------------------------------------------------------------------------
// RPL-419: 어드바이저(advisor) 사용량 관측 · 실험 arm 태그. 합성 fixture 만 쓴다.
// ---------------------------------------------------------------------------
const advisorRecords = parseClaudeSessionJsonl(fill(fs.readFileSync(path.join(fixtureDir, "advisor-session.jsonl"), "utf8")), { file: "ignored-for-output" });
const advisorById = (id) => advisorRecords.records.find((r) => r.identity.requestId === id);

check("advisor parse: iterations 의 advisor_message 건수·모델·토큰을 센다(중복 행은 첫 행 유지)", () => {
  assert.equal(advisorRecords.stats.duplicateRowsRemoved, 1);
  assert.equal(advisorRecords.records.length, 4);
  assert.deepEqual(advisorById("adv-1").usage.advisor, {
    models: ["claude-synth-advisor"],
    calls: 2,
    tokens: { input: 250, output: 50, cacheRead: 500, cacheWrite: 100 },
  });
  // 실행자(top-level) 토큰은 그대로이고 advisor 토큰과 섞이지 않는다.
  assert.equal(advisorById("adv-1").usage.input, 100);
  assert.equal(advisorById("adv-1").usage.output, 50);
});

check("advisor absent: 관측 근거가 없으면 null(UNKNOWN)이고 0으로 채우지 않는다", () => {
  assert.equal(advisorById("adv-2").usage.advisor, null);
  const fromSessionA = parseClaudeSessionJsonl(textA, { file: "ignored-for-output" });
  for (const record of fromSessionA.records) assert.equal(record.usage.advisor, null, record.identity.requestId);
});

check("advisor partial: advisorModel 만 있으면 호출 수·토큰은 null, 모델만 알려진다", () => {
  assert.deepEqual(advisorById("adv-3").usage.advisor, {
    models: ["claude-synth-advisor"],
    calls: null,
    tokens: { input: null, output: null, cacheRead: null, cacheWrite: null },
  });
});

check("advisor partial: 토큰 필드가 없는 advisor_message 가 있으면 그 필드만 null", () => {
  assert.deepEqual(advisorById("adv-4").usage.advisor, {
    models: ["claude-synth-advisor-2"],
    calls: 1,
    tokens: { input: 30, output: 5, cacheRead: 10, cacheWrite: null },
  });
});

check("advisor summary: 관측 요청만 센 advisor 합계, 실행자 합계는 advisor 와 분리", () => {
  const s = summarizeUsage(advisorRecords.records, { groupBy: "agent" });
  // 실행자 합계: 100 + 9 + 4 + 6 (advisor 토큰 280 은 섞이지 않는다)
  assert.equal(s.totals.tokens.input, 119);
  assert.equal(s.totals.tokens.output, 56);
  const a = s.totals.advisor;
  assert.equal(a.observedRequests, 3);
  assert.equal(a.calls, 3);
  assert.equal(a.callsUnknownRequests, 1);
  assert.deepEqual(a.models, ["claude-synth-advisor", "claude-synth-advisor-2"]);
  assert.deepEqual(a.tokens, { input: 280, output: 55, cacheRead: 510, cacheWrite: 100 });
  assert.deepEqual(a.unknown, { input: 1, output: 1, cacheRead: 1, cacheWrite: 2 });
  assert.equal(s.groups[0].advisor.calls, 3, "그룹(main)도 같은 값");
});

check("advisor summary: 관측이 전혀 없는 세션은 observedRequests 0, calls null", () => {
  const s = summarizeUsage(fromSessionAForAdvisor(), { groupBy: "agent" });
  assert.equal(s.totals.advisor.observedRequests, 0);
  assert.equal(s.totals.advisor.calls, null);
  assert.deepEqual(s.totals.advisor.tokens, { input: null, output: null, cacheRead: null, cacheWrite: null });
});

function fromSessionAForAdvisor() {
  return parseClaudeSessionJsonl(textA, { file: "ignored-for-output" }).records;
}

check("advisor text: 블록은 실행자 줄 뒤에 어드바이저 줄을 붙이고 원문은 없다", () => {
  const text = renderUsageText(summarizeUsage(advisorRecords.records, { groupBy: "agent" }));
  assert.ok(text.includes("어드바이저(advisor, 실행자 토큰과 별도) 모델 claude-synth-advisor, claude-synth-advisor-2 · 호출 3 (미확인 1건 제외) · 입력 280 (미확인 1건 제외) · 출력 55 (미확인 1건 제외) · 캐시 읽기 510 (미확인 1건 제외) · 캐시 쓰기 100 (미확인 2건 제외)"), text);
  assert.equal(text.includes("SYNTH_SECRET_PROMPT_MARKER"), false);
  assert.equal(text.includes("SYNTH_TOOL"), false);
});

check("advisor F1: 합계·역할 줄에 어드바이저가 붙고, 관측 없는 세션 블록은 바뀌지 않는다", () => {
  const block = claudeSessionUsageF1Block(summarizeUsage(advisorRecords.records, { groupBy: "agent" }));
  assert.ok(block.includes("- 어드바이저(advisor, 실행자 토큰과 별도) 모델 claude-synth-advisor, claude-synth-advisor-2 · 호출 3 (미확인 1건 제외)"), block);
  assert.ok(block.includes("- 역할별: main 4건 출력 56 · 어드바이저 호출 3 (미확인 1건 제외)"), block);
  assert.ok(block.includes("- 모델별: claude-synth-a 4건 출력 56 · 어드바이저 호출 3 (미확인 1건 제외)"), block);
  assert.equal(block.includes(SECRET_MARKER), false);
  const plain = claudeSessionUsageF1Block(summarizeUsage(fromSessionAForAdvisor(), { groupBy: "agent" }));
  assert.equal(plain.includes("어드바이저"), false, "관측 없으면 어드바이저 줄을 쓰지 않는다");
});

check("advisor CLI: usage session --f1 에 advisor 세션을 넣어도 원문·세션 id 가 없다", () => {
  const advisorRoot = path.join(root, "advisor-root", "projects", "synth-advisor-slug");
  fs.mkdirSync(advisorRoot, { recursive: true });
  fs.writeFileSync(path.join(advisorRoot, "synth-advisor.jsonl"), fill(fs.readFileSync(path.join(fixtureDir, "advisor-session.jsonl"), "utf8")));
  const run = runSession(["--session", "synth-advisor", "--f1", "--root", path.join(root, "advisor-root", "projects")]);
  assert.equal(run.status, 0, run.stderr);
  assert.ok(run.stdout.includes("- 어드바이저(advisor, 실행자 토큰과 별도)"), run.stdout);
  // 모델 id(claude-synth-advisor)에 세션 id 와 겹치는 부분 문자열이 있어 세션 id 는 파일 이름과 함께 검사한다.
  // 도구 이름은 이제 "main 도구" 줄에 의도적으로 나간다. 이 검사는 프롬프트·세션 id 중심으로 둔다.
  for (const bad of [SECRET_MARKER, "synth-advisor-slug", "synth-advisor.jsonl", "sessionId", "amsg-1", "adv-1"]) {
    assert.equal(run.stdout.includes(bad), false, `leak: ${bad}`);
  }
});

const runToday = (argv, env = {}) => spawnSync(process.execPath, [cli, "usage", "today", "--root", path.join(root, "projects"), ...argv], {
  env: { PATH: process.env.PATH, HOME: sessionHome, ...env },
  encoding: "utf8",
});

check("arm: --arm 값이 --json 의 experiment.arm 으로 그대로 나온다", () => {
  const run = runToday(["--json", "--arm", "pilot-1"]);
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(JSON.parse(run.stdout).experiment, { arm: "pilot-1" });
});

check("arm: 플래그가 없으면 HARNESS_EXPERIMENT_ARM 을 쓰고, 플래그가 env 보다 우선한다", () => {
  const fromEnv = runToday(["--json"], { HARNESS_EXPERIMENT_ARM: "pilot-2" });
  assert.equal(fromEnv.status, 0, fromEnv.stderr);
  assert.deepEqual(JSON.parse(fromEnv.stdout).experiment, { arm: "pilot-2" });
  const flagWins = runToday(["--json", "--arm", "pilot-3"], { HARNESS_EXPERIMENT_ARM: "pilot-2" });
  assert.deepEqual(JSON.parse(flagWins.stdout).experiment, { arm: "pilot-3" });
});

check("arm: 둘 다 없으면 experiment 는 null(태그 없음)이고 빈 문자열 env 는 없는 것으로 본다", () => {
  const none = runToday(["--json"]);
  assert.equal(JSON.parse(none.stdout).experiment, null);
  const empty = runToday(["--json"], { HARNESS_EXPERIMENT_ARM: "" });
  assert.equal(empty.status, 0, empty.stderr);
  assert.equal(JSON.parse(empty.stdout).experiment, null);
});

check("arm: 잘못된 이름(공백·기호·33자·env 포함)은 종료 코드 2, stdout 없음, 값을 되쓰지 않는다", () => {
  const cases = [
    [["--arm", "bad arm"], {}],
    [["--arm", "x;rm"], {}],
    [["--arm", "a".repeat(33)], {}],
    [["--arm", "-lead"], {}],
    [[], { HARNESS_EXPERIMENT_ARM: "bad arm!" }],
    [["--arm"], {}],
    [["--arm", "a", "--arm", "b"], {}],
  ];
  for (const [argv, env] of cases) {
    const run = runToday(argv, env);
    assert.equal(run.status, 2, JSON.stringify(argv));
    assert.equal(run.stdout, "", JSON.stringify(argv));
    assert.equal(run.stderr.includes("x;rm"), false);
    assert.equal(run.stderr.includes("bad arm!"), false);
  }
});

check("arm: usage session 텍스트 블록에 실험 arm 줄이 붙고, arm 이 없으면 기존 블록과 같다", () => {
  const tagged = runSession(["--session", "synth-session-c", "--f1", "--arm", "pilot-1", "--root", sessionRoot]);
  assert.equal(tagged.status, 0, tagged.stderr);
  assert.ok(tagged.stdout.includes("- 실험 arm: pilot-1\n"), tagged.stdout);
  const viaEnv = runSession(["--session", "synth-session-c", "--f1", "--root", sessionRoot], { HARNESS_EXPERIMENT_ARM: "pilot-4" });
  assert.ok(viaEnv.stdout.includes("- 실험 arm: pilot-4\n"), viaEnv.stdout);
  const untagged = runSession(["--session", "synth-session-c", "--f1", "--root", sessionRoot]);
  assert.equal(untagged.stdout, EXPECTED_BLOCK);
});

check("advisor 회귀: iterations 만 있고 advisor 근거가 없는 일반 요청은 어드바이저 없는 출력과 byte 동일", () => {
  // 실제 JSONL 은 advisor 를 안 쓴 요청에도 usage.iterations(type=message)를 남긴다.
  const plain = '{"type":"assistant","sessionId":"synth-plain","requestId":"plain-1","timestamp":"__TODAY_10__","message":{"id":"pmsg-1","model":"claude-synth-a","usage":{"input_tokens":12,"output_tokens":7}}}';
  const withIterations = '{"type":"assistant","sessionId":"synth-plain","requestId":"plain-1","timestamp":"__TODAY_10__","message":{"id":"pmsg-1","model":"claude-synth-a","usage":{"input_tokens":12,"output_tokens":7,"iterations":[{"type":"message","input_tokens":12,"output_tokens":7}]}}}';
  const base = parseClaudeSessionJsonl(fill(plain)).records;
  const variant = parseClaudeSessionJsonl(fill(withIterations)).records;
  assert.equal(variant[0].usage.advisor, null, "advisor 근거 없으면 관측 없음");
  const baseSummary = summarizeUsage(base, { groupBy: "agent", window });
  const variantSummary = summarizeUsage(variant, { groupBy: "agent", window });
  assert.equal(renderUsageText(variantSummary), renderUsageText(baseSummary));
  assert.equal(claudeSessionUsageF1Block(variantSummary), claudeSessionUsageF1Block(baseSummary));
  assert.equal(claudeSessionUsageF1Block(variantSummary).includes("어드바이저"), false);
  assert.equal(renderUsageText(variantSummary).includes("어드바이저"), false);
});

// ---------------------------------------------------------------------------
// RPL-141 깨어난 원인: 메인 세션 행을 순서대로 읽어 원인 7종을 붙이고, 도구 호출을 이름별로 센다.
// 합성 행만 쓴다. 본문 마커는 어떤 출력에도 나오면 안 된다.
// ---------------------------------------------------------------------------
const WAKE_BODY = "SYNTH_WAKE_BODY_MARKER";
const WAKE_STOP_BODY = "Stop hook feedback: SYNTH_STOP_MARKER";
const L = (row) => JSON.stringify(row);
const TS = "__TODAY_10__";
const userRow = (extra, content = WAKE_BODY) => ({ type: "user", sessionId: "synth-wake", timestamp: TS, message: { role: "user", content }, ...extra });
const asstRow = (requestId, usage = { input_tokens: 1, output_tokens: 1 }, blocks = [], extra = {}) => ({
  type: "assistant",
  sessionId: "synth-wake",
  requestId,
  timestamp: TS,
  message: { id: `msg-${requestId}`, model: "claude-synth-a", content: blocks, usage },
  ...extra,
});
const WAKE_CACHE = { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 100, cache_creation: { ephemeral_1h_input_tokens: 3, ephemeral_5m_input_tokens: 4 } };
const wakeText = [
  asstRow("w-0"), // 첫 원인 전 요청 → unknown
  userRow({ origin: { kind: "human" } }),
  asstRow("w-1", WAKE_CACHE, [{ type: "tool_use", id: "t1", name: "Read" }]),
  asstRow("w-1", WAKE_CACHE, [{ type: "tool_use", id: "t2", name: "mcp__srvA__do" }]), // 같은 요청의 나뉜 행: 요청은 한 번, 도구는 읽는다
  userRow({ message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: WAKE_BODY }] } }), // tool_result 는 원인 유지
  asstRow("w-2", { input_tokens: 20, output_tokens: 7 }, [{ type: "tool_use", id: "t1", name: "Read" }]), // 도구 id 중복 제거
  userRow({ isCompactSummary: true }),
  asstRow("w-3", { input_tokens: 1, output_tokens: 1 }),
  userRow({ isMeta: true, origin: { kind: "peer" } }),
  asstRow("w-4", { input_tokens: 2, output_tokens: 2 }),
  userRow({ origin: { kind: "task-notification" } }, "queued-remote-notifications " + WAKE_BODY),
  asstRow("w-5", { input_tokens: 3, output_tokens: 3 }, [{ type: "tool_use", id: "t3", name: "mcp__srvA__other" }]),
  userRow({ origin: { kind: "task-notification" } }),
  asstRow("w-6", { input_tokens: 4, output_tokens: 4 }),
  userRow({ isMeta: true }, WAKE_STOP_BODY),
  userRow({ isMeta: true }, "skill body " + WAKE_BODY), // 메타 행은 원인을 바꾸지 않는다
  asstRow("w-7", { input_tokens: 5, output_tokens: 5 }),
  userRow({}, "plain " + WAKE_BODY), // 어디에도 안 맞으면 unknown
  asstRow("w-8", { input_tokens: 6, output_tokens: 6 }),
  asstRow("w-side", { input_tokens: 99, output_tokens: 99 }, [{ type: "tool_use", id: "t9", name: "SIDE_TOOL" }], { isSidechain: true }),
].map(L).join("\n") + "\n";

const wake = analyzeMainWakeText(wakeText);
const causeOf = (key) => wake.wakeCauses.find((c) => c.cause === key);
check("wake: 원인 7종이 행 순서대로 붙고 요청 수 합은 메인 요청 수(중복·사이드체인 제외 9건)", () => {
  assert.equal(wake.wakeCauses.reduce((sum, c) => sum + c.requests, 0), 9);
  assert.equal(causeOf("owner").requests, 2, "w-1, w-2 (tool_result 는 원인 유지)");
  assert.equal(causeOf("owner").turns, 1);
  assert.equal(causeOf("compaction").requests, 1);
  assert.equal(causeOf("agent_message").requests, 1);
  assert.equal(causeOf("remote_notification").requests, 1);
  assert.equal(causeOf("agent_notification").requests, 1);
  assert.equal(causeOf("stop_hook").requests, 1, "스킬 메타 행은 원인을 바꾸지 않는다");
  assert.equal(causeOf("stop_hook").turns, 1);
  assert.equal(causeOf("unknown").requests, 2, "첫 원인 전 w-0 과 plain 행 뒤 w-8");
  assert.equal(causeOf("unknown").turns, 1);
});

check("wake: 같은 requestId 가 나뉜 행은 한 번만 세고 캐시 읽기·쓰기는 요청 단위로 합산", () => {
  const owner = causeOf("owner");
  assert.equal(owner.tokens.cacheRead, 100, "w-1 한 번만(나뉜 행 중복 제외), w-2 는 미확인");
  assert.equal(owner.unknown.cacheRead, 1, "w-2 는 cache_read 없음 → 미확인 1건");
  assert.equal(owner.cacheWrite.total, 7, "1h 3 + 5m 4, w-1 한 번");
  assert.equal(owner.cacheWrite.unknown, 1, "w-2 는 캐시 쓰기 필드 없음");
});

check("wake: 도구는 tool_use id 로 중복 제거하고 mcp__ 는 서버까지만 묶는다. 사이드체인 도구는 없다", () => {
  assert.deepEqual(wake.mainTools, [{ name: "mcp__srvA", count: 2 }, { name: "Read", count: 1 }]);
});

check("wake: 분석 결과 어디에도 본문·사이드체인 도구 이름·도구 입력 조각이 없다", () => {
  const serialized = JSON.stringify(wake);
  for (const bad of [WAKE_BODY, "SYNTH_STOP_MARKER", "SIDE_TOOL", "mcp__srvA__do"]) {
    assert.equal(serialized.includes(bad), false, `leak: ${bad}`);
  }
});

check("wake: 기록이 없으면 빈 배열이고 F1 블록에 원인·도구 줄이 없다", () => {
  const empty = analyzeMainWakeText(L(userRow({ origin: { kind: "human" } })) + "\n");
  assert.deepEqual(empty, { wakeCauses: [], mainTools: [] });
  const block = claudeSessionUsageF1Block({ ...summarizeUsage([], { groupBy: "agent" }), wakeCauses: [], mainTools: [] });
  assert.equal(block.includes("깨어난 원인별"), false);
  assert.equal(block.includes("main 도구"), false);
  assert.equal(block, claudeSessionUsageF1Block(summarizeUsage([], { groupBy: "agent" })));
});

check("wake CLI: 텍스트·--json 에 원인·도구 줄이 붙고 본문·세션 id 가 없으며 합계가 맞는다", () => {
  const wakeRoot = path.join(root, "wake-root", "projects", "synth-wake-slug");
  fs.mkdirSync(wakeRoot, { recursive: true });
  fs.writeFileSync(path.join(wakeRoot, "synth-wake.jsonl"), wakeText);
  const wakeRootArg = path.join(root, "wake-root", "projects");
  const text = runSession(["--session", "synth-wake", "--f1", "--root", wakeRootArg]);
  assert.equal(text.status, 0, text.stderr);
  assert.ok(text.stdout.includes("- 깨어난 원인별(main): 사용자 입력 1번·요청 2건·캐시 읽기 100 (미확인 1건 제외) / "), text.stdout);
  assert.ok(text.stdout.includes("- main 도구: mcp__srvA 2 / Read 1\n"), text.stdout);
  for (const bad of [WAKE_BODY, "SYNTH_STOP_MARKER", "SIDE_TOOL", "synth-wake-slug", "synth-wake.jsonl", "msg-w-1"]) {
    assert.equal(text.stdout.includes(bad), false, `leak: ${bad}`);
  }
  assert.equal(text.stdout.includes("synth-wake"), false, "세션 id 없음");

  const json = runSession(["--session", "synth-wake", "--json", "--root", wakeRootArg]);
  assert.equal(json.status, 0, json.stderr);
  const parsed = JSON.parse(json.stdout);
  const mainGroup = parsed.groups.find((g) => g.agentType === "main");
  assert.equal(parsed.wakeCauses.reduce((sum, c) => sum + c.requests, 0), mainGroup.requests, "원인별 합 = 메인 요청 수");
  assert.deepEqual(parsed.mainTools, [{ name: "mcp__srvA", count: 2 }, { name: "Read", count: 1 }]);
  assert.equal(parsed.schema, SESSION_USAGE_SCHEMA, "스키마 이름은 그대로");
  assert.equal(json.stdout.includes(WAKE_BODY), false);
});

check("wake CLI: 메인 기록이 없는 세션은 원인·도구 줄 없이 기존 블록과 같다", () => {
  const emptyRoot = path.join(root, "empty-wake-root", "projects", "synth-empty-slug");
  fs.mkdirSync(emptyRoot, { recursive: true });
  fs.writeFileSync(path.join(emptyRoot, "synth-empty.jsonl"), L(userRow({ origin: { kind: "human" } })) + "\n");
  const run = runSession(["--session", "synth-empty", "--f1", "--root", path.join(root, "empty-wake-root", "projects")]);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout, claudeSessionUsageF1Block(summarizeUsage([], { groupBy: "agent" })));
});

// ---------------------------------------------------------------------------
// RPL-141 도중 도착: attachment.queued_command 행은 깨어남(user 행)과 따로 센다.
// 깨어남은 턴 원인을 바꾸고, 도중 도착은 midTurnArrivals 와 requestsAfterArrival(참고값)만 늘린다.
// ---------------------------------------------------------------------------
const QBODY = "SYNTH_QUEUED_BODY_MARKER";
const queuedRow = (origin, prompt, id, extra = {}) => ({
  type: "attachment",
  sessionId: "synth-queued",
  timestamp: TS,
  attachment: { type: "queued_command", prompt, commandMode: "prompt", origin, delivery_id: id, source_uuid: `src-${id}`, timestamp: TS, ...extra },
});
const QSEQ = [
  asstRow("q-0"), // 첫 원인 전 → unknown
  userRow({ origin: { kind: "human" } }),
  asstRow("q-1"),
  queuedRow({ kind: "peer" }, QBODY, "d1", { isMeta: true }), // 다른 에이전트 메시지 도착
  asstRow("q-2"),
  asstRow("q-3"), // d1 뒤 요청 2건
  queuedRow({ kind: "task-notification" }, QBODY, "d2"), // 하위 에이전트 완료 알림 도착
  queuedRow({ kind: "task-notification" }, "queued-remote-notifications " + QBODY, "d3"), // 원격 알림 도착
  queuedRow({ kind: "human" }, QBODY, "d4"), // 사용자 입력 도착
  asstRow("q-4"), // d4 뒤 요청 1건
  userRow({ origin: { kind: "human" } }), // 깨어남: 창을 닫는다
  asstRow("q-5"),
  queuedRow({ kind: "auto-continuation" }, QBODY, "d5", { isMeta: true }), // 모르는 kind 는 isMeta 보다 먼저 unknown
  userRow({ origin: { kind: "task-notification" } }), // 깨어남(완료 알림)
  asstRow("q-6"),
  asstRow("q-side", { input_tokens: 9, output_tokens: 9 }, [], { isSidechain: true }),
].map(L).join("\n") + "\n";
const qWake = analyzeMainWakeText(QSEQ);
const qCause = (key) => qWake.wakeCauses.find((c) => c.cause === key);

check("queued: 도중 도착 4종(사용자·다른 에이전트·완료 알림·원격 알림)과 모르는 kind 가 각각 한 번 센다", () => {
  assert.equal(qCause("owner").midTurnArrivals, 1);
  assert.equal(qCause("agent_message").midTurnArrivals, 1);
  assert.equal(qCause("agent_notification").midTurnArrivals, 1);
  assert.equal(qCause("remote_notification").midTurnArrivals, 1);
  assert.equal(qCause("unknown").midTurnArrivals, 1, "auto-continuation + isMeta 는 unknown 도착");
});

check("queued: 도중 도착은 깨어남과 분리되어 턴 수를 바꾸지 않는다(owner 턴 2, 도착 1)", () => {
  assert.equal(qCause("owner").turns, 2);
  assert.equal(qCause("agent_notification").turns, 1, "도착(d2)은 턴이 아니다");
  assert.equal(qCause("agent_message").turns, 0);
  assert.equal(qCause("remote_notification").turns, 0);
});

check("queued: 요청 수는 턴을 시작한 원인에 귀속하고 합계는 메인 요청 수와 같다(7건)", () => {
  assert.equal(qCause("owner").requests, 5, "q-1..q-5 는 깨어남 owner 에 귀속");
  assert.equal(qCause("agent_notification").requests, 1, "q-6");
  assert.equal(qCause("unknown").requests, 1, "q-0");
  assert.equal(qWake.wakeCauses.reduce((sum, c) => sum + c.requests, 0), 7);
});

check("queued: 도착 뒤 요청은 다음 깨어남 또는 다음 도착 전까지만 참고값으로 센다", () => {
  assert.equal(qCause("agent_message").requestsAfterArrival, 2, "q-2, q-3");
  assert.equal(qCause("owner").requestsAfterArrival, 1, "q-4 (d4 뒤, 깨어남 전)");
  assert.equal(qCause("agent_notification").requestsAfterArrival, 0);
  assert.equal(qCause("remote_notification").requestsAfterArrival, 0, "다음 도착(d4) 전 요청이 없다");
  assert.equal(qCause("unknown").requestsAfterArrival, 0);
});

check("queued: 요청이 0건이어도 도착이 있는 원인 항목은 남긴다(요청 합계는 그대로)", () => {
  const onlyArrival = qCause("remote_notification");
  assert.ok(onlyArrival, "remote_notification 항목 유지");
  assert.equal(onlyArrival.requests, 0);
  assert.equal(onlyArrival.midTurnArrivals, 1);
});

check("queued: 메인 요청이 하나도 없으면 도착·깨어남이 있어도 원인 목록은 빈 배열(기존 출력 유지)", () => {
  const none = analyzeMainWakeText(L(queuedRow({ kind: "peer" }, QBODY, "d-none", { isMeta: true })) + "\n" + L(userRow({ origin: { kind: "human" } })) + "\n");
  assert.deepEqual(none.wakeCauses, []);
});

check("queued: 모르는 origin.kind 는 user 행에서도 isMeta 보다 먼저 unknown 이다", () => {
  const r = analyzeMainWakeText([asstRow("u-0"), userRow({ origin: { kind: "auto-continuation" }, isMeta: true }), asstRow("u-1")].map(L).join("\n") + "\n");
  assert.equal(r.wakeCauses.find((c) => c.cause === "unknown").turns, 1);
  assert.equal(r.wakeCauses.find((c) => c.cause === "stop_hook"), undefined);
});

check("queued: origin 이 없는 queued 행은 Stop 훅 판정만 쓰고, 그 밖의 메타는 도착으로 세지 않는다", () => {
  const r = analyzeMainWakeText([asstRow("n-0"), queuedRow(undefined, WAKE_STOP_BODY, "d-stop", { isMeta: true }), queuedRow(undefined, "skill " + QBODY, "d-skill", { isMeta: true }), asstRow("n-1")].map(L).join("\n") + "\n");
  assert.equal(r.wakeCauses.find((c) => c.cause === "stop_hook").midTurnArrivals, 1);
  assert.equal(r.wakeCauses.find((c) => c.cause === "unknown").midTurnArrivals, 0, "스킬 메타 도착은 세지 않는다");
});

check("queued CLI: 도착 줄은 신호 수임을 밝히고 본문·delivery 값이 출력에 없으며 기존 줄은 그대로다", () => {
  const qRoot = path.join(root, "queued-root", "projects", "synth-queued-slug");
  fs.mkdirSync(qRoot, { recursive: true });
  fs.writeFileSync(path.join(qRoot, "synth-queued.jsonl"), QSEQ);
  const qRootArg = path.join(root, "queued-root", "projects");
  const text = runSession(["--session", "synth-queued", "--f1", "--root", qRootArg]);
  assert.equal(text.status, 0, text.stderr);
  assert.ok(text.stdout.includes("도중 도착 신호(main"), text.stdout);
  assert.ok(text.stdout.includes("에이전트 수 아님"), text.stdout);
  assert.ok(text.stdout.includes("깨어난 원인별(main):"), text.stdout);
  for (const bad of [QBODY, "queued-remote-notifications", "d1", "d4", "src-d1", "synth-queued-slug", "synth-queued.jsonl"]) {
    assert.equal(text.stdout.includes(bad), false, `leak: ${bad}`);
  }
  const json = runSession(["--session", "synth-queued", "--json", "--root", qRootArg]);
  assert.equal(json.status, 0, json.stderr);
  const parsed = JSON.parse(json.stdout);
  const mainGroup = parsed.groups.find((g) => g.agentType === "main");
  assert.equal(parsed.wakeCauses.reduce((sum, c) => sum + c.requests, 0), mainGroup.requests, "원인별 합 = 메인 요청 수");
  assert.equal(json.stdout.includes(QBODY), false);
});

fs.rmSync(root, { recursive: true, force: true });

let failed = 0;
for (const r of results) {
  if (r.ok) {
    process.stdout.write(`PASS ${r.name}\n`);
  } else {
    failed += 1;
    process.stdout.write(`FAIL ${r.name}\n${r.error.message}\n`);
  }
}
process.stdout.write(`\n${results.length - failed}/${results.length} passed\n`);
process.exit(failed === 0 ? 0 : 1);
