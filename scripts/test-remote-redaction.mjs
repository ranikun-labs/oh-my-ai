#!/usr/bin/env node
// RPL-608: 원격 주소에 섞인 인증정보가 화면·JSON·사용 로그에 일부라도 남지 않는지, 정상 주소의 표시와 일치 판정은 그대로인지 본다.
// 값은 모두 합성이며 비밀 조각은 "zz"로 시작한다. 네트워크 대신 연결이 거부되는 로컬 포트를 쓰고 HOME·git 설정을 격리한다.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { missingCloneGuide, normalizeRemote, redactText, sanitizeUrl } from "./lib/knowledge-resolve.mjs";

const scripts = path.dirname(fileURLToPath(import.meta.url));
const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "remote-redaction-test-")));
const env = {
  PATH: process.env.PATH, HOME: base, XDG_STATE_HOME: path.join(base, "state"), TMPDIR: base,
  GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0",
};
const HOST = "127.0.0.1:1";
// 실제 ssh 접속 대신 ssh 처럼 user@host 를 넣어 거부하는 가짜를 쓴다.
fs.writeFileSync(path.join(base, "ssh"), '#!/bin/sh\nfor a; do case "$a" in *@*) echo "$a: Permission denied (publickey)." >&2;; esac; done\nexit 255\n', { mode: 0o755 });
Object.assign(env, { GIT_SSH_COMMAND: path.join(base, "ssh"), GIT_SSH_VARIANT: "ssh" });
const AMBIGUOUS = {
  at: `https://zzuser:zz1@zz2@${HOST}/o/r`,
  slash: `https://zzuser:zz1/zz2@${HOST}/o/r`,
  both: `https://zzuser:zz1@zz2/zz3@${HOST}/o/r`,
  "at+colon": `https://zzuser:zz1@zz2:zz3@${HOST}/o/r`,
  "token+slash": `https://zztok/zz2@${HOST}/r`,
  question: `https://zzuser:zz1?zz2@${HOST}/o/r`,
  "port+question": `https://zzuser:12/zz1/zz2?zz3@${HOST}/o/r`,
  hash: `https://zzuser:zz1#zz2@${HOST}/o/r`,
  "query+at": `https://${HOST}/o/r?token=zz1@zz2`,
  backslash: `https://zzuser:zz1\\zz2@${HOST}/o/r`,
  space: `https://zzuser:zz1 zz2@${HOST}/o/r`,
  newline: `https://zzuser:zz1\nzz2@${HOST}/o/r`,
  "scp+password": "zzuser:zz1@127.0.0.1:o/r",
  "no scheme": "zztok@127.0.0.1/o/r",
  "ssh+at": `ssh://zzuser:zz1@zz2@${HOST}/o/r`,
};
// 해석은 분명하지만 인증정보나 쿼리를 지워야 하는 주소
const CLEAR = {
  quote: `https://zzuser:zz1'zz2@${HOST}/o/r`,
  password: `https://zzuser:zz1@${HOST}/o/r`,
  token: `https://zztok@${HOST}/o/r`,
  colons: `https://zzuser:zz1:zz2:zz3@${HOST}/o/r`,
  "empty user": `https://:zz1@${HOST}/o/r`,
  "upper scheme": `HTTPS://zztok@${HOST}/o/r`,
  ssh: `ssh://git:zz1@${HOST}/o/r`,
  "ssh user": `ssh://zztok@${HOST}/o/r`,
  "scp user": "zztok@127.0.0.1:o/r",
  "scp+query": "git@127.0.0.1:o/r?token=zz1",
};
const LEAKY = { ...AMBIGUOUS, ...CLEAR };

let failed = 0;
function test(name, fn) {
  try { fn(); console.log(`ok - ${name}`); } catch (e) { failed += 1; console.error(`not ok - ${name}\n  ${e.message}`); }
}
// 한 시험 안의 모든 경우를 돌린 뒤 새는 것만 이름으로 모은다.
function noLeak(cases, render) {
  const leaks = Object.entries(cases).filter(([, u]) => /zz/i.test(render(u))).map(([k]) => k);
  assert.deepEqual(leaks, [], `인증정보 조각이 남은 경우: ${leaks.join(", ")}`);
}
function git(cwd, ...args) {
  const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", "-C", cwd, ...args], { encoding: "utf8", env });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
}
const repo = path.join(base, "docs", "x");
fs.mkdirSync(repo, { recursive: true });
git(repo, "init", "-q", "-b", "main");
git(repo, "commit", "-q", "--allow-empty", "-m", "x");
git(repo, "remote", "add", "origin", "https://h.invalid/o/r");
const withOrigin = url => git(repo, "config", "remote.origin.url", url);
function resolve(remote, root = path.dirname(repo)) {
  const cfg = path.join(base, "repos.json");
  fs.writeFileSync(cfg, JSON.stringify({ repos: [{ id: "x", remote, branch: "main" }] }));
  const r = spawnSync(process.execPath, [path.join(scripts, "oh-my-ai.mjs"), "knowledge", "resolve", "--root", root], { encoding: "utf8", env: { ...env, OHMYAI_KNOWLEDGE_REPO_CONFIG: cfg } });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout + r.stderr;
}

test("sanitizeUrl: 인증정보와 쿼리를 남기지 않는다", () => noLeak(LEAKY, sanitizeUrl));

test("sanitizeUrl: 정상 주소의 표시는 그대로다", () => {
  for (const [raw, want] of [
    ["https://github.com/o/r.git", "https://github.com/o/r.git"],
    ["https://user:zz@github.com/o/r.git?x=1#y", "https://github.com/o/r.git"],
    ["https://zz%40a%2Fb@github.com/o/r", "https://github.com/o/r"],
    ["git@github.com:o/r.git", "git@github.com:o/r.git"],
    ["deploy@github.com:o/r.git", "github.com:o/r.git"],
    ["ssh://git@github.com:22/o/r.git", "ssh://github.com:22/o/r.git"],
    ["/srv/a@b/r.git", "/srv/a@b/r.git"],
    ["../a@b/r", "../a@b/r"],
    ["/srv/my docs/r", "/srv/my docs/r"],
    ["file:///srv/a@b/r", "file:///srv/a@b/r"],
    ["", ""],
  ]) assert.equal(sanitizeUrl(raw), want, raw);
});

test("redactText: git 오류 문장 속 주소에서 인증정보를 남기지 않는다", () => {
  noLeak(LEAKY, u => redactText(`fatal: unable to access '${u}/': failed`));
  noLeak(LEAKY, u => redactText(`fatal: ${u}`));
  noLeak(LEAKY, u => redactText(`error: ${u} and ${u}\nhint: '${u}' end`));
  noLeak(LEAKY, u => redactText(`error: https://github.com/o/r then ${u} then https://github.com/o/r`));
});

test("redactText: 인증정보가 없는 문장과 정상 주소는 그대로다", () => {
  for (const s of [
    "fatal: unable to access 'https://github.com/o/r.git/': Could not resolve host: github.com",
    "git@github.com: Permission denied (publickey).\nfatal: Could not read from remote repository.",
    "fatal: '/srv/a@b/r' does not appear to be a git repository",
    "error: contact admin@example.invalid",
    "fatal: 'file:///srv/a@b/r' not found",
  ]) assert.equal(redactText(s), s);
  assert.equal(redactText("a https://u:zz@h/x b https://zz@k/y c"), "a https://h/x b https://k/y c");
});

test("normalizeRemote: 모호한 주소의 조각을 결과에 담지 않는다", () => noLeak(LEAKY, u => String(normalizeRemote(u))));

test("normalizeRemote: 모호한 주소는 다른 어떤 주소와도 같다고 판정하지 않는다", () => {
  const all = [
    ...Object.values(AMBIGUOUS), "https://127.0.0.1:1/o/r", "https://zz2/o/r", "git@127.0.0.1:o/r", "/o/r", "",
    // 실제로 붙는 host 는 앞쪽인데 뒤쪽 host 의 저장소로 읽히면 안 된다.
    "https://other.invalid?x@github.com/o/r", "https://other.invalid#x@github.com/o/r", "https://other.invalid/x@github.com/o/r",
    "https://a.invalid@b.invalid@github.com/o/r", "https://github.com/o/r",
  ];
  for (let i = 0; i < all.length; i++) for (let j = 0; j < all.length; j++) {
    assert.equal(normalizeRemote(all[i]) === normalizeRemote(all[j]), i === j, `${i} / ${j}`);
  }
});

test("normalizeRemote: 정상 주소의 판정은 그대로다", () => {
  const want = "github.com/o/r";
  for (const u of ["https://github.com/O/R.git/", "https://u:zz@github.com/o/r", "ssh://git@github.com/o/r.git", "git@github.com:o/r.git", "deploy@github.com:o/r.git", "ssh://deploy@github.com/o/r", "https://github.com/o/r?x=1"]) assert.equal(normalizeRemote(u), want, u);
  assert.equal(normalizeRemote("/srv/a@b/r.git"), "/srv/a@b/r");
  assert.notEqual(normalizeRemote("https://github.com/o/r2"), want);
});

test("missingCloneGuide: 주소를 숨겨야 하면 실행할 수 없는 받기 명령을 만들지 않는다", () => {
  const g = missingCloneGuide([{ id: "x", remote: AMBIGUOUS.at }], 1, "/root");
  assert.doesNotMatch(g, /zz|git clone/);
  assert.match(g, /x: .*표시하지 않음/);
  // 사용자 이름을 뺀 ssh 주소는 다른 계정으로 접속하므로 명령으로 내지 않는다. git@ 은 그대로 낸다.
  assert.doesNotMatch(missingCloneGuide([{ id: "x", remote: CLEAR["scp user"] }], 1, "/root"), /zz|git clone/);
  assert.match(missingCloneGuide([{ id: "x", remote: "git@github.com:o/r.git" }], 1, "/root"), /git clone -- 'git@github\.com:o\/r\.git'/);
});

const pick = {
  ...CLEAR,
  // git 이 주소를 다르게 끊어 오류 문장에 옮기는 모양: host 로 읽힌 토큰, 공백·줄바꿈이 든 쿼리
  "host is token ?": `https://zz1?zz2@${HOST}/o/r`,
  "host is token #": `https://zz1#zz2@${HOST}/o/r`,
  "query+space": `https://${HOST}/o/r?token=zz1 zz2`,
  "query+newline": `https://${HOST}/o/r?token=zz1\nzz2`,
  "fragment+space": `https://${HOST}/o/r#zz1 zz2`,
};
for (const k of ["at", "slash", "both", "port+question", "newline", "scp+password"]) pick[k] = AMBIGUOUS[k];
test("knowledge resolve 실제 실행: 받는 안내와 불일치 경고에 남지 않는다", () => {
  const empty = path.join(base, "empty");
  fs.mkdirSync(empty);
  noLeak(pick, u => resolve(u, empty));
  noLeak(pick, u => { withOrigin(u); return resolve("https://h.invalid/a/b"); });
});

test("knowledge resolve 실제 실행: fetch 실패 경고에 남지 않고, 정상 주소의 실패 이유는 보인다", () => {
  noLeak(pick, u => { withOrigin(u); return resolve(u); });
  // 정상 주소와 비밀번호만 지우면 되는 주소의 실패 이유는 계속 보여 준다.
  for (const u of [`https://${HOST}/o/r`, CLEAR.password]) { withOrigin(u); assert.match(resolve(u), /fetch 실패: fatal: unable to access 'https:\/\/127/); }
});

test("사용 로그: repo 값에 인증정보 조각을 저장하지 않고, 정상 주소는 그대로 저장한다", () => {
  let n = 0;
  const logged = u => {
    withOrigin(u);
    const state = path.join(base, `log-${n++}`);
    const r = spawnSync(process.execPath, [path.join(scripts, "harness-event.mjs"), "emit", "skill-start", "--skill", "p", "--runtime", "codex"], { cwd: repo, encoding: "utf8", env: { ...env, XDG_STATE_HOME: state } });
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(fs.readFileSync(path.join(state, "oh-my-ai", "harness-usage.log"), "utf8")).repo;
  };
  noLeak(LEAKY, logged);
  assert.equal(logged(AMBIGUOUS.at), "x"); // 해석할 수 없으면 기존처럼 폴더 이름
  assert.equal(logged("https://u:zz@github.com/o/r.git"), "github.com/o/r");
  assert.equal(logged("git@github.com:o/r.git"), "github.com/o/r");
  assert.equal(logged("/srv/a@b/r.git"), "a@b/r");
});

test("git-work-preflight 실제 실행: 보고서에 남지 않고, 모호한 주소면 확인 불가로 멈춘다", () => {
  const bin = path.join(base, "bin");
  fs.mkdirSync(bin);
  const seen = path.join(base, "gh-args");
  // REST shape (gh api repos/<o>/<r>): the repository reply. The PR list (pulls) answers an empty page.
  const reply = JSON.stringify({ node_id: "R1", full_name: "o/r", fork: false, parent: null, default_branch: "main", html_url: "file:///nonexistent" });
  fs.writeFileSync(path.join(bin, "gh"), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${seen}'\ncase "$*" in\n  *pulls*) printf '%s' '[]' ;;\n  *) printf '%s' '${reply}' ;;\nesac\n`, { mode: 0o755 });
  const run = (u, key = "remote.origin.url") => {
    withOrigin("https://github.com/o/r");
    spawnSync("git", ["-C", repo, "config", "--unset-all", "remote.origin.pushurl"], { env });
    git(repo, "config", key, u);
    fs.rmSync(seen, { force: true });
    const r = spawnSync("bash", [path.join(scripts, "git-work-preflight.sh"), "--repository", repo, "--canonical-repository", "o/r", "--push-remote", "origin",
      "--expected-base-branch", "main", "--execution-policy", "suggest-only", "--consumer", "manual-review"], { encoding: "utf8", env: { ...env, PATH: `${bin}:${env.PATH}` } });
    return { out: r.stdout + r.stderr, gh: fs.readFileSync(seen, "utf8") };
  };
  noLeak(LEAKY, u => { const r = run(u); return r.out + r.gh; });
  noLeak({ at: AMBIGUOUS.at, slash: AMBIGUOUS.slash }, u => run(u, "remote.origin.pushurl").out);
  assert.match(run(AMBIGUOUS.at).out, /Preflight Result: NOT_VERIFIABLE[\s\S]*Configured Fetch URL has ambiguous credentials/);
  assert.match(run(AMBIGUOUS.at, "remote.origin.pushurl").out, /Configured Push URL has ambiguous credentials/);
  for (const [u, want] of [["https://u:zz@github.com/o/r", "https\\://github.com/o/r"], ["git@github.com:o/r.git", "git@github.com\\:o/r.git"], ["ssh://git@github.com/o/r", "ssh\\://git@github.com/o/r"]]) {
    const { out } = run(u);
    assert.ok(out.includes(`Configured Fetch URL: ${want}\n`), out.match(/Configured Fetch URL.*/)?.[0]);
    assert.match(out, /Repository Verification: SAME_CANONICAL_REPOSITORY/);
  }
});

fs.rmSync(base, { recursive: true, force: true });
if (failed) { console.error(`${failed} failed`); process.exit(1); }
console.log("passed: remote redaction");
