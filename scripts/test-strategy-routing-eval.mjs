#!/usr/bin/env node
// strategy 라우팅 eval 판정 로직 단위 테스트 (RPL-560). fixture 이벤트로 판정만 검사하며 claude CLI를 호출하지 않는다.
// 실행: node scripts/test-strategy-routing-eval.mjs
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  CRITERIA_VERSION,
  parseStream,
  extractCommandNames,
  findTranscript,
  judgeCase,
  makeIsolatedConfig,
  extractResponseText,
  trustPathsFor,
  TRUST_WARNING_RE,
} from "./run-strategy-routing-eval.mjs";

let failures = 0;
function check(name, fn) {
  try {
    fn();
    console.log(`PASS ${name}`);
  } catch (err) {
    failures += 1;
    console.log(`FAIL ${name}\n  ${err.message.split("\n").slice(0, 4).join("\n  ")}`);
  }
}

const skillLine = name => JSON.stringify({
  type: "assistant",
  message: { content: [{ type: "tool_use", name: "Skill", input: { skill: name } }] },
});
const initLine = sid => JSON.stringify({ type: "system", subtype: "init", session_id: sid });
const userCommandLine = cmd => JSON.stringify({
  type: "user",
  message: { role: "user", content: `<command-message>${cmd.replace(/^\//, "")}</command-message> <command-name>${cmd}</command-name> <command-args>x</command-args>` },
});

check("criteria_version is v2", () => {
  assert.equal(CRITERIA_VERSION, "v2");
});

check("parseStream reads first session id and every Skill tool_use in order", () => {
  const text = [initLine("sid-1"), skillLine("strategy"), "not json", skillLine("research")].join("\n");
  const parsed = parseStream(text);
  assert.equal(parsed.sessionId, "sid-1");
  assert.deepEqual(parsed.skillCalls, ["strategy", "research"]);
});

check("extractCommandNames reads command-name tags from user messages only", () => {
  const transcript = [
    userCommandLine("/전략"),
    JSON.stringify({ type: "assistant", message: { content: "<command-name>/strategy</command-name>" } }),
    "broken line",
  ].join("\n");
  assert.deepEqual(extractCommandNames(transcript), ["/전략"]);
});

check("explicit /전략 with command injection only counts as strategy call (v2)", () => {
  const r = judgeCase({ prompt: "/전략 다음 분기 정해줘", candidates: ["strategy"], skillCalls: [], commandNames: ["/전략"], transcriptFound: true });
  assert.equal(r.match, true);
  assert.equal(r.observed_via, "command_injection");
  assert.equal(r.criteria, "tool_use_or_command_injection");
});

check("explicit /strategy with Skill tool_use counts as strategy call", () => {
  const r = judgeCase({ prompt: "/strategy 방향 골라줘", candidates: ["strategy"], skillCalls: ["strategy"], commandNames: [], transcriptFound: false });
  assert.equal(r.match, true);
  assert.equal(r.observed_via, "tool_use");
});

check("explicit slash with no Skill and no transcript is NOT_VERIFIABLE, not guessed", () => {
  const r = judgeCase({ prompt: "/전략 판단", candidates: ["strategy"], skillCalls: [], commandNames: [], transcriptFound: false });
  assert.equal(r.status, "NOT_VERIFIABLE");
  assert.equal(r.match, null);
});

check("explicit slash with transcript but no injection is a real none (match false)", () => {
  const r = judgeCase({ prompt: "/전략 판단", candidates: ["strategy"], skillCalls: [], commandNames: [], transcriptFound: true });
  assert.equal(r.status, "RAN");
  assert.equal(r.match, false);
  assert.equal(r.observed_skill, "none");
});

check("uppercase /STRATEGY injection is not accepted (no alias), so it stays a miss", () => {
  const r = judgeCase({ prompt: "/STRATEGY 판단", candidates: ["strategy"], skillCalls: [], commandNames: ["/STRATEGY"], transcriptFound: true });
  assert.equal(r.match, false);
});

check("natural-language case keeps v1 rule: only the first Skill tool_use counts", () => {
  const hit = judgeCase({ prompt: "다음 분기 방향을 전략적으로 판단해줘", candidates: ["strategy"], skillCalls: ["strategy"], commandNames: [] });
  assert.equal(hit.match, true);
  assert.equal(hit.criteria, "tool_use_first");
  const inj = judgeCase({ prompt: "다음 분기 방향을 전략적으로 판단해줘", candidates: ["strategy"], skillCalls: [], commandNames: ["/strategy"], transcriptFound: true });
  assert.equal(inj.match, false, "command injection must not count for natural-language cases");
});

check("out-of-scope natural case (no candidates) passes when strategy is not the first Skill", () => {
  const r = judgeCase({ prompt: "배포 체크리스트 만들어줘", candidates: [], skillCalls: [] });
  assert.equal(r.match, true);
});

check("findTranscript locates <session>.jsonl under projects and returns null when missing", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rpl560-test-"));
  try {
    const proj = path.join(dir, "projects", "-some-slug");
    fs.mkdirSync(proj, { recursive: true });
    fs.writeFileSync(path.join(proj, "sid-9.jsonl"), userCommandLine("/전략") + "\n");
    assert.equal(findTranscript(dir, "sid-9"), path.join(proj, "sid-9.jsonl"));
    assert.equal(findTranscript(dir, "missing"), null);
    assert.equal(findTranscript(dir, null), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

check("makeIsolatedConfig writes only a trust entry for the repo root", () => {
  const cfg = makeIsolatedConfig("/tmp/example-repo-root");
  try {
    const data = JSON.parse(fs.readFileSync(path.join(cfg, ".claude.json"), "utf8"));
    assert.deepEqual(Object.keys(data), ["projects"]);
    assert.equal(data.projects["/tmp/example-repo-root"].hasTrustDialogAccepted, true);
    assert.equal(fs.existsSync(path.join(cfg, ".credentials.json")), false);
  } finally {
    fs.rmSync(cfg, { recursive: true, force: true });
  }
});

check("makeIsolatedConfig gives every attempt its own dir and each dir can be removed alone (RPL-560)", () => {
  const a = makeIsolatedConfig(["/tmp/example-repo-root", "/tmp/example-main-root"]);
  const b = makeIsolatedConfig(["/tmp/example-repo-root", "/tmp/example-main-root"]);
  try {
    assert.notEqual(a, b);
    const data = JSON.parse(fs.readFileSync(path.join(a, ".claude.json"), "utf8"));
    assert.equal(data.projects["/tmp/example-main-root"].hasTrustDialogAccepted, true);
    fs.rmSync(a, { recursive: true, force: true });
    assert.equal(fs.existsSync(a), false);
    assert.equal(fs.existsSync(b), true);
  } finally {
    fs.rmSync(a, { recursive: true, force: true });
    fs.rmSync(b, { recursive: true, force: true });
  }
});

check("trustPathsFor includes the main checkout path when run from a worktree (RPL-560)", () => {
  const here = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
  const paths = trustPathsFor(here);
  assert.equal(paths[0], fs.realpathSync(here));
  assert.ok(paths.length >= 1);
});

check("extractResponseText returns assistant text blocks in order and ignores tool_use", () => {
  const text = [
    initLine("sid-2"),
    JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: "Skill", input: { skill: "strategy" } }] } }),
    JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "직접 답변입니다." }] } }),
  ].join("\n");
  assert.equal(extractResponseText(text), "직접 답변입니다.");
  assert.equal(extractResponseText(JSON.stringify({ type: "result", result: "최종" })), "최종");
  assert.equal(extractResponseText("broken"), "");
});

check("trust warning regex matches the CLI notice and not unrelated text", () => {
  assert.equal(TRUST_WARNING_RE.test("Ignoring 20 permissions.allow entries: this workspace has not been trusted."), true);
  assert.equal(TRUST_WARNING_RE.test("exit 0"), false);
});

if (failures > 0) {
  console.log(`${failures} test(s) failed`);
  process.exit(1);
}
console.log("all strategy routing eval judge tests passed");
