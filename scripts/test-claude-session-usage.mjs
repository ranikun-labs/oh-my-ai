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
