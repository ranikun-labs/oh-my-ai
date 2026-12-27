#!/usr/bin/env node
// RPL-392: a remote whose owner cannot be determined is judged like an unknown owner, so the Jira tracking check still runs.
// All addresses are synthetic. Nothing here contacts a remote: pre-push gets a fake git runner, the hook only reads local config.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runPrePushCli } from "./jira-tracking-pre-push.mjs";
import { evaluatePreToolUse, EXTERNAL_OWNER, OPT_IN_MARKER, remoteOwnerOf } from "./lib/jira-tracking-guard.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "rpl392-owner-"));
for (const name of Object.keys(process.env)) if (name.startsWith("GIT_")) delete process.env[name];
Object.assign(process.env, { HOME: tmp, XDG_CONFIG_HOME: tmp, XDG_STATE_HOME: tmp, GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: "1" });
process.env.CLAUDE_CODE_REMOTE = "true";

const UNKNOWN = {
  https: "https://sample:onepart@twopart@github.com/ranikun-labs/x",
  ssh: "ssh://sample:onepart@twopart@github.com/ranikun-labs/x",
  "https with port": "https://sample:onepart@twopart@github.com:443/ranikun-labs/x.git",
};
const EXTERNAL = {
  "plain GitHub": "https://github.com/acme/x",
  GitLab: "https://gitlab.com/acme/x",
  "GitLab with userinfo": "https://sample:onepart@gitlab.com/acme/x",
  "GitLab with @ in the path": "https://gitlab.com/@acme/x",
  "ssh alias": "git@github-work:acme/x.git",
  "local path": "/srv/a@b/x.git",
};
const FIX_HINT = /인증 정보를 빼거나 URL 인코딩/u;
const PARTS = /onepart|twopart/u;

const SHA = "1".repeat(40);
const pushLine = branch => `refs/heads/${branch} ${SHA} refs/heads/${branch} ${"0".repeat(40)}\n`;
const fakeGit = message => args => (args[0] === "rev-list" ? `${SHA}\n` : `${SHA}\x1f${message}\x1e`);

let repoCount = 0;
function repoWith(url) {
  repoCount += 1;
  const dir = path.join(tmp, `case-${repoCount}`, "repo");
  fs.mkdirSync(dir, { recursive: true });
  for (const args of [["init", "-q", "-b", "no-key"], ["remote", "add", "origin", url]]) {
    const r = spawnSync("git", args, { cwd: dir, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
  }
  return dir;
}
const prePush = (url, branch, message, { name = "origin", cwd = tmp } = {}) => runPrePushCli([name, url], pushLine(branch), { cwd, run: fakeGit(message) });
const hook = (cwd, command) => evaluatePreToolUse({ tool_name: "Bash", tool_input: { command }, cwd })?.hookSpecificOutput;

let failures = 0;
let count = 0;
function test(name, fn) {
  count += 1;
  try {
    fn();
    console.log(`ok - ${name}`);
  } catch (error) {
    failures += 1;
    console.error(`FAIL - ${name}: ${error.message}`);
  }
}

for (const [label, url] of Object.entries(UNKNOWN)) {
  test(`unknown owner (${label}): owner is unknown, not external`, () => assert.equal(remoteOwnerOf(url), null));
  test(`unknown owner (${label}): keyless push is blocked by pre-push, with the fix and no address parts`, () => {
    for (const name of ["origin", url]) {
      const r = prePush(url, "no-key", "no key", { name });
      assert.equal(r.status, 1);
      assert.match(r.stderr, FIX_HINT);
      assert.doesNotMatch(r.stderr, PARTS);
    }
  });
  test(`unknown owner (${label}): keyed branch and commit pass pre-push`, () => {
    assert.equal(prePush(url, "feat/RPL-1-sample", "work (RPL-1)").status, 0);
  });
  test(`unknown owner (${label}): Claude hook denies keyless push and PR creation, with the fix and no address parts`, () => {
    const dir = repoWith(url);
    for (const command of ["git push -u origin no-key", "git push", `git push ${url} no-key`, "gh pr create --title t --body b"]) {
      const out = hook(dir, command);
      assert.equal(out?.permissionDecision, "deny", command.split(" ").slice(0, 3).join(" "));
      assert.match(out.permissionDecisionReason, FIX_HINT);
      assert.doesNotMatch(out.permissionDecisionReason, PARTS);
    }
  });
  test(`unknown owner (${label}): Claude hook allows keyed push and PR creation`, () => {
    const dir = repoWith(url);
    assert.equal(hook(dir, "git push -u origin feat/RPL-1-sample"), undefined);
    assert.equal(hook(dir, "gh pr create --head feat/RPL-1-sample --title 'work (RPL-1)' --body b"), undefined);
  });
}

for (const [label, url] of Object.entries(EXTERNAL)) {
  test(`external repository (${label}) stays exempt`, () => {
    assert.notEqual(remoteOwnerOf(url), null);
    if (label !== "plain GitHub") assert.equal(remoteOwnerOf(url), EXTERNAL_OWNER);
    assert.equal(prePush(url, "no-key", "no key").status, 0);
    const dir = repoWith(url);
    assert.equal(hook(dir, "git push -u origin no-key"), undefined);
    assert.equal(hook(dir, "gh pr create --title t --body b"), undefined);
  });
}

test("a known managed address is still blocked, without the address hint", () => {
  const url = "https://github.com/ranikun-labs/x";
  const r = prePush(url, "no-key", "no key");
  assert.equal(r.status, 1);
  assert.doesNotMatch(r.stderr, FIX_HINT);
  const out = hook(repoWith(url), "git push -u origin no-key");
  assert.equal(out?.permissionDecision, "deny");
  assert.doesNotMatch(out.permissionDecisionReason, FIX_HINT);
});

test("an opted-in repository is blocked without the hint: changing the address would not exempt it", () => {
  const dir = repoWith(UNKNOWN.https);
  fs.mkdirSync(path.dirname(path.join(dir, OPT_IN_MARKER)), { recursive: true });
  fs.writeFileSync(path.join(dir, OPT_IN_MARKER), "");
  const r = prePush(UNKNOWN.https, "no-key", "no key", { cwd: dir });
  assert.equal(r.status, 1);
  assert.doesNotMatch(r.stderr, FIX_HINT);
  const out = hook(dir, "git push -u origin no-key");
  assert.equal(out?.permissionDecision, "deny");
  assert.doesNotMatch(out.permissionDecisionReason, FIX_HINT);
});

test("a remote written with a shell variable is still denied, not failed", () => {
  assert.equal(hook(repoWith(UNKNOWN.https), "git push \"$REMOTE\" no-key")?.permissionDecision, "deny");
});

test("the real hook entry point denies a keyless push in a cloud session", () => {
  const r = spawnSync(process.execPath, [path.join(root, "scripts/oh-my-ai.mjs"), "hook", "claude", "PreToolUse"], {
    input: JSON.stringify({ tool_name: "Bash", tool_input: { command: "git push -u origin no-key" }, cwd: repoWith(UNKNOWN.https) }),
    encoding: "utf8",
    timeout: 10000,
  });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /"permissionDecision":\s*"deny"/u);
  assert.match(r.stdout, /RPL-392|RPL-166/u);
  assert.doesNotMatch(r.stdout + r.stderr, PARTS);
});

test("a local session without the marker is still not checked", () => {
  process.env.CLAUDE_CODE_REMOTE = "";
  try {
    for (const url of Object.values(UNKNOWN)) {
      assert.equal(prePush(url, "no-key", "no key").status, 0);
      const dir = repoWith(url);
      assert.equal(hook(dir, "git push -u origin no-key"), undefined);
      assert.equal(hook(dir, "gh pr create --title t --body b"), undefined);
    }
  } finally {
    process.env.CLAUDE_CODE_REMOTE = "true";
  }
});

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`${count - failures}/${count} passed`);
process.exitCode = failures ? 1 : 0;
