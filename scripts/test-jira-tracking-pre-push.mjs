#!/usr/bin/env node
// RPL-166 real-git tests for the Jira tracking check on the native pre-push path.
// Uses the same wiring as the git-identity suite: core.hooksPath (repo-local) points at hooks/git-identity, whose
// pre-push runs the identity guard and then the Jira tracking check on the same stdin. Remotes are mapped ssh aliases
// served by a fake ssh transport to a local bare repository. No network, no global git config, no real keys.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { evaluatePrePushBranchNames, runPrePushCli } from "./jira-tracking-pre-push.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const HOOKS_DIR = path.join(ROOT, "hooks", "git-identity");
const WORK_EMAIL = "work@example.invalid";
const MAPPED_REMOTE = "git@github-work:acme-work/repo.git";
const MARKER_REL = path.join(".oh-my-ai", "jira-tracking.enabled");

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "rpl166-prepush-"));
const home = path.join(tmp, "home");
const xdg = path.join(tmp, "xdg");
const bareParent = path.join(tmp, "bare");
const bareFor = dir => path.join(bareParent, `${path.basename(dir)}.git`);
fs.mkdirSync(home, { recursive: true });
fs.mkdirSync(path.join(xdg, "oh-my-ai"), { recursive: true });
fs.mkdirSync(bareParent, { recursive: true });
fs.writeFileSync(path.join(tmp, "gitconfig-global"), "");
fs.writeFileSync(
  path.join(xdg, "oh-my-ai", "git-identity.json"),
  JSON.stringify({
    schema_version: 1,
    rules: [{ match: "github.com/acme-work/*", author_email: WORK_EMAIL, author_name: "Work Example", github_user: "work-example", ssh_host_alias: "github-work" }],
  }),
);
const fakeSsh = path.join(tmp, "fake-ssh.sh");
fs.writeFileSync(
  fakeSsh,
  `#!/bin/sh\nfor last; do :; done\ncase "$last" in\n  *receive-pack*) exec git receive-pack "$FAKE_SSH_BARE" ;;\n  *upload-pack*) exec git upload-pack "$FAKE_SSH_BARE" ;;\n  *) echo "fake-ssh: unexpected command" >&2; exit 1 ;;\nesac\n`,
);
fs.chmodSync(fakeSsh, 0o755);

const baseEnv = () => ({
  PATH: `${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH ?? ""}`,
  HOME: home,
  XDG_CONFIG_HOME: xdg,
  GIT_CONFIG_GLOBAL: path.join(tmp, "gitconfig-global"),
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_SSH_COMMAND: fakeSsh,
});

function git(cwd, args, extraEnv = {}) {
  return spawnSync("git", args, { cwd, env: { ...baseEnv(), FAKE_SSH_BARE: bareFor(cwd), ...extraEnv }, encoding: "utf8", detached: true });
}
function gitOk(cwd, args, extraEnv = {}) {
  const r = git(cwd, args, extraEnv);
  assert.equal(r.status, 0, `git ${args.join(" ")} failed: ${r.stderr}`);
  return r.stdout.trim();
}

const results = [];
function test(name, fn) {
  results.push({ name, fn });
}

// Mapped-remote repository. The opt-in marker is optional and is toggled per case (checked at push time).
function newRepo(name, { optedIn = true } = {}) {
  const dir = path.join(tmp, name);
  fs.mkdirSync(dir, { recursive: true });
  gitOk(tmp, ["init", "-q", "--bare", "-b", "main", bareFor(dir)]);
  gitOk(dir, ["init", "-q", "-b", "main"]);
  gitOk(dir, ["config", "user.name", "Work Example"]);
  gitOk(dir, ["config", "user.email", WORK_EMAIL]);
  gitOk(dir, ["config", "core.hooksPath", HOOKS_DIR]);
  gitOk(dir, ["remote", "add", "origin", MAPPED_REMOTE]);
  if (optedIn) setOptIn(dir, true);
  return dir;
}
function setOptIn(dir, on) {
  const file = path.join(dir, MARKER_REL);
  if (on) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "");
  } else {
    fs.rmSync(file, { force: true });
  }
}

let fileCounter = 0;
// Commits one file with the given message. Returns the new HEAD sha.
function commit(dir, message) {
  fileCounter += 1;
  const name = `f-${fileCounter}.txt`;
  fs.writeFileSync(path.join(dir, name), name);
  gitOk(dir, ["add", name]);
  gitOk(dir, ["commit", "-q", "-m", message]);
  return gitOk(dir, ["rev-parse", "HEAD"]);
}
// Remote refs as "<sha> <ref>" lines, read from the bare repository behind the mapped alias.
function remoteRefs(dir) {
  return gitOk(bareFor(dir), ["for-each-ref", "--format=%(objectname) %(refname)"]);
}
function remoteSha(dir, ref) {
  const line = remoteRefs(dir).split("\n").find(l => l.endsWith(` ${ref}`));
  return line ? line.split(" ")[0] : null;
}
// Pushes must fail (blocked) and leave the remote ref unchanged. Returns the push result.
function expectBlocked(dir, args, ref, label) {
  const before = remoteSha(dir, ref);
  const r = git(dir, ["push", ...args]);
  assert.notEqual(r.status, 0, `${label}: push should be blocked\n${r.stdout}${r.stderr}`);
  assert.equal(remoteSha(dir, ref), before, `${label}: remote ref must not move`);
  assert.match(r.stderr, /RPL-166/, `${label}: block must come from the Jira check\n${r.stderr}`);
  return r;
}
function expectAllowed(dir, args, ref, label) {
  const r = git(dir, ["push", ...args]);
  assert.equal(r.status, 0, `${label}: push should be allowed\n${r.stdout}${r.stderr}`);
  assert.notEqual(remoteSha(dir, ref), null, `${label}: remote ref missing`);
  return r;
}

// ---------- branch name and commit message rules (real pushes) ----------

test("push: keyless branch with keyless commit is blocked by pre-push (no ref written)", () => {
  const dir = newRepo("pp-keyless");
  commit(dir, "work without key");
  expectBlocked(dir, ["origin", "main"], "refs/heads/main", "main keyless");
});

test("push: keyed branch name allows keyless commits", () => {
  const dir = newRepo("pp-branch-key");
  commit(dir, "work without key");
  gitOk(dir, ["checkout", "-q", "-b", "feat/RPL-166-ok"]);
  commit(dir, "more work");
  expectAllowed(dir, ["origin", "feat/RPL-166-ok"], "refs/heads/feat/RPL-166-ok", "branch key");
});

test("push: keyless branch allowed when every new commit carries a key", () => {
  const dir = newRepo("pp-commit-key");
  commit(dir, "RPL-9 first");
  commit(dir, "RPL-9 second");
  expectAllowed(dir, ["origin", "main"], "refs/heads/main", "commit keys");
});

test("push: one keyless commit among keyed commits blocks the ref", () => {
  const dir = newRepo("pp-mixed");
  commit(dir, "RPL-9 keyed");
  commit(dir, "no key here");
  expectBlocked(dir, ["origin", "main"], "refs/heads/main", "mixed commits");
});

test("push: not opted-in repository is not guarded", () => {
  const dir = newRepo("pp-unopted", { optedIn: false });
  commit(dir, "work without key");
  expectAllowed(dir, ["origin", "main"], "refs/heads/main", "unopted");
});

// ---------- forms the PreToolUse string parser cannot see (RPL-166 9차 review list) ----------

test("push origin : (matching) of a keyless branch is blocked", () => {
  const dir = newRepo("pp-colon-matching");
  commit(dir, "RPL-1 base");
  gitOk(dir, ["push", "-q", "origin", "main"], {});
  gitOk(dir, ["checkout", "-q", "-b", "feat/no-ticket"]);
  commit(dir, "RPL-1 base on branch");
  gitOk(dir, ["-c", "core.hooksPath=/dev/null", "push", "-q", "origin", "feat/no-ticket"]); // RPL-392 setup: seed the remote-side keyless branch without the hook
  setOptIn(dir, true);
  commit(dir, "keyless follow-up");
  gitOk(dir, ["config", "push.default", "matching"]);
  expectBlocked(dir, ["origin", ":"], "refs/heads/feat/no-ticket", "push origin :");
});

test("push.default=matching with a keyless matching branch is blocked", () => {
  const dir = newRepo("pp-default-matching");
  commit(dir, "RPL-1 base");
  gitOk(dir, ["push", "-q", "origin", "main"]);
  gitOk(dir, ["checkout", "-q", "-b", "feat/no-ticket"]);
  commit(dir, "RPL-1 base on branch");
  gitOk(dir, ["-c", "core.hooksPath=/dev/null", "push", "-q", "origin", "feat/no-ticket"]); // RPL-392 setup: seed the remote-side keyless branch without the hook
  commit(dir, "keyless follow-up");
  gitOk(dir, ["config", "push.default", "matching"]);
  expectBlocked(dir, ["origin"], "refs/heads/feat/no-ticket", "push.default=matching");
});

test("remote.origin.push=refs/heads/* with a keyless branch is blocked", () => {
  const dir = newRepo("pp-remote-push-config");
  commit(dir, "RPL-1 base");
  gitOk(dir, ["checkout", "-q", "-b", "feat/no-ticket"]);
  commit(dir, "keyless work");
  gitOk(dir, ["config", "remote.origin.push", "refs/heads/*:refs/heads/*"]);
  const r = git(dir, ["push", "origin"]);
  assert.notEqual(r.status, 0, `remote.origin.push: keyless branch must be blocked\n${r.stderr}`);
  assert.match(r.stderr, /feat\/no-ticket/, "block names the keyless branch");
  assert.equal(remoteSha(dir, "refs/heads/feat/no-ticket"), null, "keyless branch must not be created on the remote");
});

test("push origin : deleting a remote branch is allowed (documented decision)", () => {
  const dir = newRepo("pp-delete");
  commit(dir, "RPL-1 base");
  gitOk(dir, ["checkout", "-q", "-b", "feat/RPL-901-old"]);
  commit(dir, "RPL-1 old");
  gitOk(dir, ["push", "-q", "origin", "feat/RPL-901-old"]);
  gitOk(dir, ["checkout", "-q", "main"]);
  const r = git(dir, ["push", "origin", ":feat/RPL-901-old"]);
  assert.equal(r.status, 0, `delete should be allowed: ${r.stderr}`);
  assert.equal(remoteSha(dir, "refs/heads/feat/RPL-901-old"), null, "remote branch removed");
});

// ---------- RPL-392 branch-name rule on refs (pure: the refs git would send) ----------
const Z = "0".repeat(40);
const S1 = "1".repeat(40);
const S2 = "2".repeat(40);
test("RPL-392 new remote branch with a non-matching name is blocked", () => {
  const r = evaluatePrePushBranchNames([`refs/heads/feat/x ${S1} refs/heads/feat/x ${Z}`]);
  assert.equal(r.blocked.length, 1);
  assert.equal(r.blocked[0].ref, "refs/heads/feat/x");
});
test("RPL-392 update of an existing remote branch with a non-matching name is only warned", () => {
  const r = evaluatePrePushBranchNames([`refs/heads/feat/x ${S1} refs/heads/feat/x ${S2}`]);
  assert.equal(r.blocked.length, 0);
  assert.equal(r.warnings.length, 1);
});
test("RPL-392 compliant, integration and claude/ names", () => {
  const lines = [
    `refs/heads/feat/RPL-1-a ${S1} refs/heads/feat/RPL-1-a ${Z}`,
    `refs/heads/main ${S1} refs/heads/main ${S2}`,
    `refs/heads/claude/foo ${S1} refs/heads/claude/foo ${Z}`,
  ];
  const r = evaluatePrePushBranchNames(lines);
  assert.equal(r.blocked.length, 0);
  assert.equal(r.warnings.length, 1, "claude/ is warned, not blocked");
});
test("RPL-392 tag pushes are outside the branch-name rule", () => {
  const r = evaluatePrePushBranchNames([`refs/tags/v1.0 ${S1} refs/tags/v1.0 ${Z}`, `refs/tags/RPL-392-v1 ${S1} refs/tags/RPL-392-v1 ${Z}`]);
  assert.equal(r.blocked.length, 0);
  assert.equal(r.warnings.length, 0);
});
test("RPL-392 perf/build/revert/style types pass", () => {
  const lines = ["perf", "build", "revert", "style"].map(t => `refs/heads/${t}/RPL-1-a ${S1} refs/heads/${t}/RPL-1-a ${Z}`);
  const r = evaluatePrePushBranchNames(lines);
  assert.equal(r.blocked.length, 0);
  assert.equal(r.warnings.length, 0);
});
test("RPL-392 new branch named review/x is blocked; a delete line is ignored", () => {
  const r = evaluatePrePushBranchNames([
    `refs/heads/review/x ${S1} refs/heads/review/x ${Z}`,
    `(delete) ${Z} refs/heads/review/y ${S1}`,
  ]);
  assert.equal(r.blocked.length, 1);
  assert.equal(r.blocked[0].ref, "refs/heads/review/x");
});

// RPL-392: strict claude/* for Ranikun repositories (new remote branch denied, existing one only warned).
test("RPL-392 strictClaude denies a new claude/* remote branch", () => {
  const r = evaluatePrePushBranchNames([`refs/heads/claude/foo ${S1} refs/heads/claude/foo ${Z}`], { strictClaude: true });
  assert.equal(r.blocked.length, 1);
  assert.equal(r.blocked[0].ref, "refs/heads/claude/foo");
});
test("RPL-392 strictClaude only warns an existing remote claude/* branch", () => {
  const r = evaluatePrePushBranchNames([`refs/heads/claude/foo ${S1} refs/heads/claude/foo ${S2}`], { strictClaude: true });
  assert.equal(r.blocked.length, 0);
  assert.equal(r.warnings.length, 1);
});
// RPL-392: runPrePushCli enforcement scope in cloud mode (no marker). Real checkouts, real commit without a key.
{
  // Base commit (keyed) plus a tip commit carrying the message under test. The stdin the hook sees is built from these two shas.
  const commitIn = (dir, message, file) => {
    fs.writeFileSync(path.join(dir, file), file);
    spawnSync("git", ["-C", dir, "add", file], { encoding: "utf8" });
    spawnSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "-m", message], { encoding: "utf8" });
    return spawnSync("git", ["-C", dir, "rev-parse", "HEAD"], { encoding: "utf8" }).stdout.trim();
  };
  const realRepo = (label, origin, branch, tipMessage) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `rpl392-pp-${label}-`));
    spawnSync("git", ["init", "-q", "-b", branch, dir], { encoding: "utf8" });
    const base = commitIn(dir, "RPL-1 base", "base.txt");
    const tip = commitIn(dir, tipMessage, "tip.txt");
    spawnSync("git", ["-C", dir, "remote", "add", "origin", origin], { encoding: "utf8" });
    return { dir, base, tip };
  };
  const withCloud = (value, fn) => {
    const before = process.env.CLAUDE_CODE_REMOTE;
    if (value === undefined) delete process.env.CLAUDE_CODE_REMOTE; else process.env.CLAUDE_CODE_REMOTE = value;
    try { return fn(); } finally {
      if (before === undefined) delete process.env.CLAUDE_CODE_REMOTE; else process.env.CLAUDE_CODE_REMOTE = before;
    }
  };
  // A claude/* name passes the name rule on an existing remote branch (warn only), so the commit keys decide it. Keyless
  // tip = the key check really runs and blocks. A new claude/* branch hits the strict name rule in Ranikun.
  const runCase = ({ label, cwdOrigin, remoteUrl, branch = "claude/x", mode = "existing", tipMessage, cloud, expectStatus }) => test(`RPL-392 pre-push ${label}`, () => {
    const { dir, base, tip } = realRepo(label.replace(/\W+/gu, "-"), cwdOrigin, branch, tipMessage);
    try {
      const remoteSha = mode === "new" ? Z : base;
      const stdin = `refs/heads/${branch} ${tip} refs/heads/${branch} ${remoteSha}\n`;
      const result = withCloud(cloud ? "true" : undefined, () => runPrePushCli(["origin", remoteUrl], stdin, { cwd: dir }));
      assert.equal(result.status, expectStatus, `${result.stderr}`);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  const RANIKUN = "https://github.com/ranikun-labs/x.git";
  const ACME = "https://github.com/acme/x.git";
  runCase({ label: "external owner in cloud skips a keyless commit", cwdOrigin: ACME, remoteUrl: ACME, tipMessage: "keyless tip", cloud: true, expectStatus: 0 });
  runCase({ label: "evil path is not read as Ranikun", cwdOrigin: "https://evil.com/github.com/ranikun-labs/x.git", remoteUrl: "https://evil.com/github.com/ranikun-labs/x.git", tipMessage: "keyless tip", cloud: true, expectStatus: 0 });
  runCase({ label: "Ranikun cloud without marker blocks a keyless existing claude/* commit", cwdOrigin: RANIKUN, remoteUrl: RANIKUN, tipMessage: "keyless tip", cloud: true, expectStatus: 1 });
  runCase({ label: "Ranikun cloud allows an existing claude/* branch whose new commit has a key (MINOR-01)", cwdOrigin: RANIKUN, remoteUrl: RANIKUN, tipMessage: "RPL-392 work", cloud: true, expectStatus: 0 });
  runCase({ label: "Ranikun local without marker is not checked", cwdOrigin: RANIKUN, remoteUrl: RANIKUN, tipMessage: "keyless tip", cloud: false, expectStatus: 0 });
  runCase({ label: "Ranikun cloud blocks a new claude/* branch by name", cwdOrigin: RANIKUN, remoteUrl: RANIKUN, mode: "new", tipMessage: "RPL-392 work", cloud: true, expectStatus: 1 });
  runCase({ label: "port 443 URL is recognised as Ranikun (MAJOR-01)", cwdOrigin: "https://github.com:443/ranikun-labs/x.git", remoteUrl: "https://github.com:443/ranikun-labs/x.git", tipMessage: "keyless tip", cloud: true, expectStatus: 1 });
  runCase({ label: "pre-push judges the URL git passes, not the origin (Ranikun URL, external origin)", cwdOrigin: ACME, remoteUrl: RANIKUN, tipMessage: "keyless tip", cloud: true, expectStatus: 1 });
  runCase({ label: "pre-push judges the URL git passes, not the origin (external URL, Ranikun origin)", cwdOrigin: RANIKUN, remoteUrl: ACME, tipMessage: "keyless tip", cloud: true, expectStatus: 0 });
}

// ---------- credentials in the remote URL (RPL-608) ----------
// Synthetic secrets start with "SYNTH_". The verdict must stay the same; only the printed address changes.
const SYNTH_CLEAR = "https://user:SYNTH_a@example.invalid/acme/x";
const SYNTH_AMBIGUOUS = [
  "https://user:SYNTH_a@SYNTH_b@example.invalid/acme/x",
  "https://user:SYNTH_a/SYNTH_b@example.invalid/acme/x",
  "https://user:SYNTH_a SYNTH_b@example.invalid/acme/x",
  "user:SYNTH_a@example.invalid:acme/x",
];
const noSynth = (text, label) => assert.doesNotMatch(text, /synth_/i, label);

test("RPL-608 a blocked push hides credentials in the remote name and keeps the verdict", () => {
  const dir = newRepo("pp-608-block");
  const sha = commit(dir, "work without key");
  const line = `refs/heads/main ${sha} refs/heads/main ${Z}\n`;
  for (const url of [SYNTH_CLEAR, ...SYNTH_AMBIGUOUS]) {
    const r = runPrePushCli([url, url], line, { cwd: dir });
    assert.equal(r.status, 1, r.stderr);
    assert.match(r.stderr, /refs\/heads\/main: RPL 키 없는 커밋 1개/);
    noSynth(r.stderr, "blocked");
  }
  assert.match(runPrePushCli([SYNTH_CLEAR, SYNTH_CLEAR], line, { cwd: dir }).stderr, /원격 https:\/\/example\.invalid\/acme\/x\)/);
  assert.match(runPrePushCli(["origin", MAPPED_REMOTE], line, { cwd: dir }).stderr, /원격 origin\)/);
  assert.match(runPrePushCli(["", MAPPED_REMOTE], line, { cwd: dir }).stderr, /원격 \(이름 없음\)\)/);
});

test("RPL-608 a keyed commit is still allowed whatever the address looks like", () => {
  const dir = newRepo("pp-608-allow");
  const sha = commit(dir, "RPL-9 keyed");
  for (const url of [SYNTH_CLEAR, ...SYNTH_AMBIGUOUS]) {
    const r = runPrePushCli([url, url], `refs/heads/main ${sha} refs/heads/main ${Z}\n`, { cwd: dir });
    assert.deepEqual(r, { status: 0, stderr: "" });
  }
});

test("RPL-608 a git error hides credentials, also when the address crosses the length limit", () => {
  const dir = newRepo("pp-608-error");
  const line = `refs/heads/main ${S1} refs/heads/main ${Z}\n`;
  for (const url of [SYNTH_CLEAR, ...SYNTH_AMBIGUOUS]) {
    for (let pad = 230; pad <= 320; pad += 5) {
      const run = () => { throw new Error(`${"x".repeat(pad)} '${url}': failed`); };
      for (const name of [url, "origin"]) {
        const r = runPrePushCli([name, url], line, { cwd: dir, run });
        assert.equal(r.status, 1);
        noSynth(r.stderr, `${name === url ? "url" : "origin"} pad ${pad}`);
      }
    }
  }
  // The real git error stays readable for a normal remote.
  const real = runPrePushCli(["origin", MAPPED_REMOTE], line, { cwd: dir });
  assert.equal(real.status, 1);
  assert.match(real.stderr, /fail-closed\): git rev-list failed: fatal: bad object 1{40}/);
});

test("RPL-608 git push <url> through the real hook does not print the password", () => {
  const dir = newRepo("pp-608-real");
  commit(dir, "work without key");
  // git passes the typed address as the remote name and the rewritten one as the URL, so the push reaches the fake host.
  const typed = "https://user:SYNTH_a@github.com/acme-work/repo";
  gitOk(dir, ["config", `url.${MAPPED_REMOTE}.insteadOf`, typed]);
  const r = expectBlocked(dir, [typed, "main"], "refs/heads/main", "push <url>");
  assert.match(r.stderr, /원격 https:\/\/github\.com\/acme-work\/repo\)/);
  noSynth(r.stderr.split("\n").filter(text => !text.startsWith("error: ")).join("\n"), "hook output"); // "error:" lines are git's own
});

// RPL-392 review (MINOR-02): every test is registered above and runs here, after all registrations. Before this, the loop ran
// early, so later registrations were counted but never executed.
const failures = [];
for (const { name, fn } of results) {
  try {
    fn();
    console.log(`PASS ${name}`);
  } catch (error) {
    failures.push(name);
    console.log(`FAIL ${name}`);
    console.log(`     ${(error.message ?? String(error)).split("\n").slice(0, 8).join("\n     ")}`);
  }
}
fs.rmSync(tmp, { recursive: true, force: true });
console.log(`${results.length - failures.length}/${results.length} passed`);
process.exitCode = failures.length === 0 ? 0 : 1;
