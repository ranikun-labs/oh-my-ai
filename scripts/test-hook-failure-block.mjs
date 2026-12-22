#!/usr/bin/env node
// RPL-401: 병합 가드 훅이 판정을 내지 못하면(시간 초과·비정상 종료) 도구 호출이 막혀야 한다.
// 훅이 죽으면 훅 안에서는 막을 수 없으므로 실행기의 onFailure=block 이 막는다. 이 시험은 그 설정이
// (1) 원본에 있고 (2) 훅 명령이 실패를 숨기지 않으며 (3) 이미 설치된 환경에도 배포되는지 본다.
// 실행기가 실제로 막는지는 이 시험이 증명하지 않는다. 네트워크와 실제 홈 설정은 쓰지 않는다.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SOURCE = path.join(HERE, "..", "claude", "settings.json");
const INSTALLER = path.join(HERE, "merge-runtime-hooks.mjs");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "rpl401-failure-block-"));
const source = JSON.parse(fs.readFileSync(SOURCE, "utf8"));
const bashGroup = (settings) => settings.hooks.PreToolUse.find((group) => group.matcher.startsWith("^(Bash|"));

// 한 묶음이 실패해도 나머지를 끝까지 확인한다(수정 전/후 비교용).
const failures = [];
let passed = 0;
const check = (name, fn) => {
  try { fn(); passed++; console.log(`ok - ${name}`); } catch (error) { failures.push(name); console.log(`not ok - ${name}: ${String(error.message).split("\n")[0]}`); }
};

check("Bash 가드 훅은 실패하면 도구 호출을 막도록 등록돼 있다", () => {
  assert.equal(bashGroup(source).hooks.length, 1);
  assert.equal(bashGroup(source).hooks[0].onFailure, "block");
});

// 실행기는 0·2 가 아닌 종료코드를 실패로 본다. 훅 명령의 셸 분기가 가드의 죽음을 정상 종료로 바꾸면 안 된다.
for (const [name, body] of [["exit 1", "exit 1"], ["SIGKILL", "kill -9 $$"]]) {
  check(`가드 프로세스가 죽으면(${name}) 훅 명령도 실패로 끝난다`, () => {
    const home = fs.mkdtempSync(path.join(tmp, "home-"));
    fs.mkdirSync(path.join(home, ".local", "bin"), { recursive: true });
    fs.writeFileSync(path.join(home, ".local", "bin", "oh-my-ai"), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    const r = spawnSync("/bin/sh", ["-c", bashGroup(source).hooks[0].command], { input: "{}", encoding: "utf8", env: { ...process.env, HOME: home }, timeout: 10000 });
    assert.ok(r.status !== 0 && r.status !== 2, `종료코드 ${r.status}`);
    assert.equal(r.stdout, "");
  });
}

const installer = (mode, target) => {
  const r = spawnSync(process.execPath, [INSTALLER, "--mode", mode, "--runtime", "claude", "--source", SOURCE, "--target", target], { encoding: "utf8", timeout: 20000 });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
};
const userHook = { type: "command", command: "echo user-hook", timeout: 3, onFailure: "continue" };
const cases = [
  ["제한 시간만 다른 설치본", (hook) => { hook.timeout = 5; }],
  ["실패 시 동작만 없는 설치본", (hook) => { delete hook.onFailure; }],
  ["실패 시 동작을 continue 로 둔 설치본", (hook) => { hook.onFailure = "continue"; }],
];
for (const [index, [name, change]] of cases.entries()) {
  check(`${name}에 원본 값을 배포하고 사용자 훅은 그대로 둔다`, () => {
    const target = path.join(tmp, `target-${index}.json`);
    const installed = structuredClone(source);
    change(bashGroup(installed).hooks[0]);
    bashGroup(installed).hooks.push(userHook);
    installed.theme = "user-theme";
    fs.writeFileSync(target, JSON.stringify(installed));

    assert.equal(installer("check", target), "incomplete");
    installer("merge", target);
    const merged = JSON.parse(fs.readFileSync(target, "utf8"));
    assert.equal(bashGroup(merged).hooks[0].timeout, 15);
    assert.equal(bashGroup(merged).hooks[0].onFailure, "block");
    assert.deepEqual(bashGroup(merged).hooks[1], userHook);
    assert.equal(bashGroup(merged).hooks.length, 2);
    assert.equal(merged.theme, "user-theme");
    assert.equal(installer("check", target), "ready");

    const once = fs.readFileSync(target, "utf8");
    installer("merge", target);
    assert.equal(fs.readFileSync(target, "utf8"), once, "두 번째 설치는 파일을 바꾸지 않아야 한다");
  });
}

fs.rmSync(tmp, { recursive: true, force: true });
assert.deepEqual(failures, [], `RPL-401 실패 ${failures.length}건`);
console.log(`all ${passed} groups passed`);
