#!/usr/bin/env node
// RPL-533 (#644 1번): 병합 가드 훅은 시작 기준 4초 안에 반드시 결과(deny)를 내야 한다.
// 훅 제한(5초)을 넘으면 훅이 취소되고, 같은 명령의 gh-merge-allow 허용만 남을 수 있기 때문이다.
// 실제 훅 프로세스를 띄우고, 느린 gh 대역(10초 대기)을 PATH 앞에 둔다. 네트워크에 닿지 않는다.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HOOK = path.join(HERE, "oh-my-ai.mjs");
const SHA = "a".repeat(40);
const input = JSON.stringify({
  tool_name: "Bash",
  tool_input: { command: `gh api -X PUT repos/ranikun-labs/oh-my-ai/pulls/644/merge -f merge_method=rebase -f sha=${SHA}` },
  cwd: os.tmpdir(),
  permission_mode: "default",
});

const stubDir = fs.mkdtempSync(path.join(os.tmpdir(), "rpl533-slow-gh-"));
fs.writeFileSync(path.join(stubDir, "gh"), "#!/bin/sh\nsleep 10\n", { mode: 0o755 });

const started = Date.now();
const r = spawnSync("node", [HOOK, "hook", "claude", "PreToolUse"], {
  input,
  encoding: "utf8",
  env: { ...process.env, PATH: `${stubDir}:${process.env.PATH}` },
  timeout: 20000,
});
const elapsed = Date.now() - started;

// RPL-401: 모듈을 읽는 데 1.6초가 걸려도(느린 디스크·CPU 경합) 예산은 프로세스 시작부터 세므로 같은 상한 안에 deny 가 나와야 한다.
const bootDelay = path.join(stubDir, "boot-delay.mjs");
fs.writeFileSync(bootDelay, 'if ((process.argv[1] ?? "").endsWith("oh-my-ai.mjs")) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1600);\n');
const slowBootStarted = Date.now();
const slowBoot = spawnSync("node", ["--import", pathToFileURL(bootDelay).href, HOOK, "hook", "claude", "PreToolUse"], {
  input,
  encoding: "utf8",
  env: { ...process.env, PATH: `${stubDir}:${process.env.PATH}` },
  timeout: 20000,
});
const slowBootElapsed = Date.now() - slowBootStarted;
fs.rmSync(stubDir, { recursive: true, force: true });

assert.ok(elapsed < 4600, `훅이 ${elapsed}ms 걸렸다(상한 4600ms, 훅 제한 5초 안에서 deny 가 나와야 한다)`);
const out = JSON.parse(r.stdout.trim() || "{}");
assert.equal(out.hookSpecificOutput?.permissionDecision, "deny", "시간 예산을 넘기면 deny 여야 한다");
console.log(`ok - 느린 gh 대역에서도 훅이 ${elapsed}ms 안에 deny 를 낸다`);

assert.ok(slowBootElapsed >= 1600, "시작 지연이 주입되지 않았다");
assert.ok(slowBootElapsed < 4600, `모듈 읽기가 느릴 때 훅이 ${slowBootElapsed}ms 걸렸다(상한 4600ms)`);
assert.equal(JSON.parse(slowBoot.stdout.trim() || "{}").hookSpecificOutput?.permissionDecision, "deny", "시작이 느려도 시간 예산을 넘기면 deny 여야 한다");
console.log(`ok - 모듈 읽기가 1.6초 늦어도 훅이 ${slowBootElapsed}ms 안에 deny 를 낸다`);
console.log("all 2 groups passed");
