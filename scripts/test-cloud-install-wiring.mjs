#!/usr/bin/env node
// RPL-502: 설치 경로(make install-shared)가 Cloud 세션 자동 갱신 기록 파일을 실제로 만드는지 고정하는 회귀 테스트.
// 원인: record-managed-head 는 setup 마지막 단계로 문서에만 있고 설치 경로 어디에서도 호출되지 않았다.
// 그래서 auto-update-state.json 이 생기지 않았고 Cloud detached 체크아웃 갱신 경로가 시작되지 못했다.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function installSharedCommands() {
  // make -n 은 명령을 실행하지 않고 전개된 명령만 출력한다.
  return execFileSync("make", ["-n", "-C", root, "install-shared"], { encoding: "utf8", env: { ...process.env, CLAUDE_CODE_REMOTE: "" } });
}

const checks = [];
function check(name, fn) {
  checks.push({ name, fn });
}

check("install-shared records the managed Cloud checkout (auto-update state file)", () => {
  const out = installSharedCommands();
  assert.match(out, /session-start-auto-update\.mjs record-managed-head/,
    "install-shared must call record-managed-head so the auto-update state file exists");
});

check("Cloud-only model policy install runs in a Cloud session and is skipped elsewhere", () => {
  // make -n 이 출력한 Cloud 분기 셸 줄만 떼어 실제로 실행한다. 스텁 스크립트로 호출 여부만 본다.
  const line = installSharedCommands().split("\n").find(l => l.includes("cloud-setup-model-policy.sh"));
  assert.ok(line, "install-shared must reference cloud-setup-model-policy.sh");
  const dir = mkdtempSync(path.join(tmpdir(), "rpl502-"));
  try {
    mkdirSync(path.join(dir, "scripts"));
    writeFileSync(path.join(dir, "scripts", "cloud-setup-model-policy.sh"), "#!/bin/sh\necho CLOUD_POLICY_RAN\n", { mode: 0o755 });
    const run = remote => execFileSync("sh", ["-c", line], { cwd: dir, encoding: "utf8", env: { PATH: process.env.PATH, CLAUDE_CODE_REMOTE: remote } });
    assert.match(run("true"), /CLOUD_POLICY_RAN/, "Cloud session (CLAUDE_CODE_REMOTE=true) must run the policy install");
    assert.doesNotMatch(run(""), /CLOUD_POLICY_RAN/, "non-Cloud session must not run the policy install");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

let failed = 0;
for (const { name, fn } of checks) {
  try {
    fn();
    console.log(`PASS ${name}`);
  } catch (err) {
    failed += 1;
    console.log(`FAIL ${name}\n  ${err.message.split("\n")[0]}`);
  }
}
if (failed > 0) {
  console.log(`${failed} check(s) failed`);
  process.exitCode = 1;
} else {
  console.log(`all ${checks.length} check(s) passed`);
}
