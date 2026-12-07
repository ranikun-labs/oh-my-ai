#!/usr/bin/env node
// RPL-337: 영어 위주 보고를 막는 Stop 훅의 판정과 실제 hook 진입점(oh-my-ai hook claude Stop)을 검증한다.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cli = path.join(root, "scripts", "oh-my-ai.mjs");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "korean-guard-"));
let passed = 0;
const test = (name, fn) => { fn(); passed += 1; console.log(`ok - ${name}`); };

const english = "I finished the implementation of the requested feature and verified that every test passes on the final commit. ".repeat(4);
const korean = "요청하신 기능 구현을 마쳤고 마지막 커밋에서 모든 테스트가 통과하는 것을 확인했습니다. 남은 위험은 없습니다. ".repeat(4);

function run(payload, env = {}) {
  const input = typeof payload === "string" ? payload : JSON.stringify(payload);
  const result = spawnSync(process.execPath, [cli, "hook", "claude", "Stop"], {
    input, encoding: "utf8", env: { ...process.env, HARNESS_REPORT_LANG: "", ...env },
  });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}
const blocked = (out) => { const parsed = JSON.parse(out); assert.equal(parsed.decision, "block"); assert.match(parsed.reason, /RPL-326/); };

test("영어 보고는 차단한다", () => blocked(run({ last_assistant_message: english })));
test("한국어 보고는 통과한다", () => assert.equal(run({ last_assistant_message: korean }), ""));
test("코드·경로 위주에 짧은 한국어는 통과한다", () => {
  const code = "```js\n" + "const handleSubmitRequest = async (userInput) => { return fetchSomething(userInput); };\n".repeat(10) + "```\n";
  const paths = "scripts/lib/korean-report-guard.mjs scripts/oh-my-ai.mjs https://example.com/very/long/path/to/some/resource `inlineIdentifierName` 3210241e0de45c0c8862b49b8e31c086d51af65f\n";
  assert.equal(run({ last_assistant_message: `수정했습니다.\n${code}\n${paths}`.concat(paths.repeat(5)) }), "");
});
test("짧은 영어(200자 미만)는 통과한다", () => assert.equal(run({ last_assistant_message: "Done. All tests pass." }), ""));
test("stop_hook_active 면 통과한다", () => assert.equal(run({ last_assistant_message: english, stop_hook_active: true }), ""));
test("HARNESS_REPORT_LANG=any 면 통과한다", () => assert.equal(run({ last_assistant_message: english }, { HARNESS_REPORT_LANG: "any" }), ""));
test("깨진 입력은 통과한다", () => {
  assert.equal(run("{not json"), "");
  assert.equal(run(""), "");
  assert.equal(run("[1,2]"), "");
  assert.equal(run({ transcript_path: path.join(tmp, "missing.jsonl") }), "");
  assert.equal(run({}), "");
});
test("transcript 대체 경로로 마지막 assistant 텍스트를 읽는다", () => {
  const file = path.join(tmp, "t.jsonl");
  const line = (o) => JSON.stringify(o);
  fs.writeFileSync(file, [
    line({ type: "user", message: { role: "user", content: "상태 알려줘" } }),
    line({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: korean }] } }),
    line({ type: "user", message: { role: "user", content: "again" } }),
    line({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", name: "Bash", input: {} }, { type: "text", text: english }] } }),
  ].join("\n") + "\n");
  blocked(run({ transcript_path: file }));
  fs.writeFileSync(file, [
    line({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: english }] } }),
    line({ type: "user", message: { role: "user", content: "다시" } }),
    line({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: korean }] } }),
  ].join("\n") + "\n");
  assert.equal(run({ transcript_path: file }), "");
});
test("last_assistant_message 가 transcript 보다 우선한다", () => {
  const file = path.join(tmp, "p.jsonl");
  fs.writeFileSync(file, JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: english }] } }) + "\n");
  assert.equal(run({ transcript_path: file, last_assistant_message: korean }), "");
});

test("blockquote(>) 로 인용한 영어 로그는 세지 않는다", () => {
  const log = "> ERROR the build failed because the dependency resolver could not find a compatible version of the package\n".repeat(6);
  assert.ok(log.length > 300);
  const shortKo = "빌드가 실패했습니다. 원인 로그는 아래와 같습니다.";
  assert.equal(run({ last_assistant_message: `${shortKo}\n\n${log}` }), "");
  blocked(run({ last_assistant_message: `${shortKo}\n\n${log.replace(/^> /gm, "")}` }));
  blocked(run({ last_assistant_message: english }));
});
test("차단 사유에 코드 블록 안내가 들어 있다", () => {
  assert.match(JSON.parse(run({ last_assistant_message: english })).reason, /코드 블록으로 감싸세요/);
});

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`${passed} passed`);
