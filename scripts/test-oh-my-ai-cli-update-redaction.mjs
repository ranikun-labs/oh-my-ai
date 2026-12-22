#!/usr/bin/env node
// RPL-608: ohmyai update 가 원격 조회에 실패할 때 저장소 주소 속 인증정보를 남기지 않는지 실제 CLI 로 본다.
// 값은 모두 합성이고 비밀 조각은 "zz"로 시작한다. 연결이 거부되는 로컬 포트와 가짜 ssh 를 써서 외부 네트워크를 쓰지 않는다.
import { assert, spawnSync, fs, path, test, cli, makeFixture, pushPeerCommit, finish } from "./lib/oh-my-ai-cli-test-kit.mjs";

const HOST = "127.0.0.1:1";
const LEAKY = {
  password: `https://zzuser:zzpw@${HOST}/o/r`,
  at: `https://zzuser:zz1@zz2@${HOST}/o/r`,
  slash: `https://zzuser:zz1/zz2@${HOST}/o/r`,
  both: `https://zzuser:zz1@zz2/zz3@${HOST}/o/r`,
  "at+colon": `https://zzuser:zz1@zz2:zz3@${HOST}/o/r`,
  "token+slash": `https://zztok/zz2@${HOST}/r`,
  colons: `https://zzuser:zz1:zz2:zz3@${HOST}/o/r`,
  question: `https://zzuser:zz1?zz2@${HOST}/o/r`,
  "port+question": `https://zzuser:12/zz1/zz2?zz3@${HOST}/o/r`,
  hash: `https://zzuser:zz1#zz2@${HOST}/o/r`,
  "host is token ?": `https://zz1?zz2@${HOST}/o/r`,
  "host is token #": `https://zz1#zz2@${HOST}/o/r`,
  "query+at": `https://${HOST}/o/r?token=zz1@zz2`,
  "query+space": `https://${HOST}/o/r?token=zz1 zz2`,
  space: `https://zzuser:zz1 zz2@${HOST}/o/r`,
  newline: `https://zzuser:zz1\nzz2@${HOST}/o/r`,
  "scp+password": "zzuser:zz1@127.0.0.1:o/r",
  "scp+query": "git@127.0.0.1:o/r?token=zz1",
  "scp user": "zztok@127.0.0.1:o/r",
  "ssh user": `ssh://zztok@${HOST}/o/r`,
  "ssh+at": `ssh://zzuser:zz1@zz2@${HOST}/o/r`,
};

const sb = makeFixture("update-redaction");
const bin = path.join(sb.base, "bin");
fs.mkdirSync(bin);
const script = (name, body) => fs.writeFileSync(path.join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
// ssh 처럼 접속 대상(user@host)과 원격 명령(경로)을 오류에 옮긴다.
script("fake-ssh", 'echo "$*: Permission denied (publickey)." >&2\nexit 255');
const env = { GIT_SSH_COMMAND: path.join(bin, "fake-ssh"), GIT_SSH_VARIANT: "ssh", GIT_TERMINAL_PROMPT: "0" };
// fetch 만 성공한 것으로 두어 바로 뒤의 ls-remote 실패 경로를 실제 git 으로 실행한다.
const realGit = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
fs.mkdirSync(path.join(bin, "skip-fetch"));
script("skip-fetch/git", `for a; do [ "$a" = fetch ] && exit 0; done\nexec '${realGit}' "$@"`);
const skipFetch = { ...env, PATH: `${path.join(bin, "skip-fetch")}:${process.env.PATH}` };

function update(url, extra) {
  const set = spawnSync(realGit, ["-C", sb.clone, "config", "remote.origin.url", url], { encoding: "utf8" });
  assert.equal(set.status, 0, set.stderr);
  return cli(sb, ["update", "--ref", "origin/master"], extra);
}
function noLeak(extra, message) {
  const leaks = [];
  for (const [name, url] of Object.entries(LEAKY)) {
    const r = update(url, extra);
    assert.equal(r.status, 1, `${name}: ${r.stdout}`);
    assert.match(r.stderr, message, name);
    assert.match(r.stderr, /\(no changes made\)\n$/, name);
    if (/zz/i.test(r.stdout + r.stderr)) leaks.push(name);
  }
  assert.deepEqual(leaks, [], `인증정보 조각이 남은 경우 ${leaks.length}/${Object.keys(LEAKY).length}: ${leaks.join(", ")}`);
}

test("update: fetch 실패 안내에 인증정보가 남지 않는다", () => noLeak(env, /^fetch failed for remote "origin": /));

test("update: 원격 브랜치 확인 실패 안내에 인증정보가 남지 않는다", () => noLeak(skipFetch, /^확인 불가: 원격 origin의 브랜치 master를 확인하지 못했습니다: /));

test("update: 정상 주소의 실패 이유는 git 이 준 그대로 보인다", () => {
  for (const [url, why] of [
    [`https://${HOST}/o/r`, /unable to access 'https:\/\/127\.0\.0\.1:1\/o\/r\/': .*connect/],
    [LEAKY.password, /unable to access 'https:\/\/127\.0\.0\.1:1\/o\/r\/': .*connect/],
    ["git@127.0.0.1:o/r.git", /git@127\.0\.0\.1 .*o\/r\.git.*: Permission denied \(publickey\)\.\n[\s\S]*Could not read from remote repository/],
    [path.join(sb.base, "no@such", "r.git"), /no@such\/r\.git' does not appear to be a git repository/],
  ]) {
    for (const extra of [env, skipFetch]) {
      const r = update(url, extra);
      assert.equal(r.status, 1);
      assert.match(r.stderr, why);
    }
  }
});

test("update: 정상 원격이면 확인과 갱신이 그대로 성공한다", () => {
  pushPeerCommit(sb, "peer.txt", "peer\n");
  const check = update(sb.remote, env);
  assert.equal(check.status, 0, check.stderr);
  assert.match(check.stdout, /ahead 0 · behind 1 .* behind/);
  const apply = cli(sb, ["update", "--ref", "origin/master", "--apply"], env);
  assert.equal(apply.status, 0, `${apply.stdout}\n${apply.stderr}`);
  assert.match(apply.stdout, /fast-forwarded to origin\/master/);
  assert.equal(fs.readFileSync(path.join(sb.clone, "peer.txt"), "utf8"), "peer\n");
});

finish("oh-my-ai cli tests (update redaction)");
