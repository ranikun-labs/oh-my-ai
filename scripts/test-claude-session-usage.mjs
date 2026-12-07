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
  collectClaudeUsage,
  parseClaudeSessionJsonl,
  renderUsageText,
  runUsageCommand,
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
