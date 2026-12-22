#!/usr/bin/env node
// RPL-533 Delta N-1·N-2: 시간 예산은 훅 진입점에서만 켜진다. 켜지 않은 프로세스(pr-finish·CLI)는 4초가 지나도 GitHub 읽기를 막지 않는다.
// 훅 프로세스에서는 SIGTERM 을 무시하는 gh 대역이 있어도 4.6초 안에 deny 가 나와야 한다(SIGKILL 로 끊는다).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const LIB = pathToFileURL(path.join(HERE, "lib", "merge-boundary.mjs")).href;
const HOOK = path.join(HERE, "oh-my-ai.mjs");
const SHA = "a".repeat(40);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "rpl533-budget-scope-"));

// 1) 예산을 켜지 않은 프로세스: 4.2초 뒤에도 gh 대역 호출이 값을 돌려준다.
const okStub = path.join(tmp, "ok"); fs.mkdirSync(okStub);
fs.writeFileSync(path.join(okStub, "gh"), "#!/bin/sh\nprintf '[]'\n", { mode: 0o755 });
const offCode = `
  const m = await import(${JSON.stringify(LIB)});
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 4200);
  const budgetOk = m.budgetTimeout(1000) === 1000;
  const comments = m.listPrComments("ranikun-labs/oh-my-ai", 644, process.cwd(), process.env);
  console.log(JSON.stringify({ budgetOk, commentsIsArray: Array.isArray(comments) }));
`;
const off = spawnSync(process.execPath, ["--input-type=module", "-e", offCode], { cwd: tmp, encoding: "utf8", env: { ...process.env, PATH: `${okStub}:${process.env.PATH}` }, timeout: 20000 });
assert.equal(off.status, 0, off.stderr);
const offOut = JSON.parse(off.stdout.trim());
assert.equal(offOut.budgetOk, true, "예산을 켜지 않은 프로세스에서 budgetTimeout 이 throw 하면 안 된다");
assert.equal(offOut.commentsIsArray, true, "4초 뒤에도 코멘트 읽기가 gh 대역을 호출해 배열을 돌려줘야 한다");
console.log("ok - 예산을 켜지 않은 프로세스는 4초 뒤에도 GitHub 읽기가 된다(pr-finish 경로)");

// 2) 훅 프로세스: SIGTERM 을 무시하는 느린 gh 대역에서도 4.6초 안에 deny.
const slowStub = path.join(tmp, "slow"); fs.mkdirSync(slowStub);
fs.writeFileSync(path.join(slowStub, "gh"), "#!/bin/sh\ntrap '' TERM\nsleep 10\n", { mode: 0o755 });
const input = JSON.stringify({
  tool_name: "Bash",
  tool_input: { command: `gh api -X PUT repos/ranikun-labs/oh-my-ai/pulls/644/merge -f merge_method=rebase -f sha=${SHA}` },
  cwd: tmp,
  permission_mode: "default",
});
const started = Date.now();
const hook = spawnSync("node", [HOOK, "hook", "claude", "PreToolUse"], { input, encoding: "utf8", env: { ...process.env, PATH: `${slowStub}:${process.env.PATH}` }, timeout: 20000 });
const elapsed = Date.now() - started;
assert.ok(elapsed < 4600, `SIGTERM 무시 gh 대역에서 훅이 ${elapsed}ms 걸렸다(상한 4600ms)`);
const out = JSON.parse(hook.stdout.trim() || "{}");
assert.equal(out.hookSpecificOutput?.permissionDecision, "deny", "시간 초과는 deny 여야 한다");
assert.match(out.hookSpecificOutput?.permissionDecisionReason ?? "", /GitHub 조회 실패/, "조회 실패는 main 승격 문구보다 먼저 조회 실패 사유로 말해야 한다(N-4)");
console.log(`ok - SIGTERM 을 무시하는 gh 대역에서도 훅이 ${elapsed}ms 안에 deny 를 낸다(SIGKILL)`);

fs.rmSync(tmp, { recursive: true, force: true });
console.log("all 2 groups passed");
