#!/usr/bin/env node
// 설치 채널(update.channel) 저장·판정·doctor 표시 시험(RPL-481).
// 임시 HOME/XDG 와 로컬 bare 원격만 쓴다. 채널 판정은 setup.sh 를 읽지 않으므로 점검 스크립트는 빈 것으로 바꿔 빠르게 돈다.
import { assert, fs, path, test, cli, envFor, git, makeFixture, finish, root } from "./lib/oh-my-ai-cli-test-kit.mjs";
import { CHANNEL_MARKER, resolveUpdateChannel } from "./lib/update-channel.mjs";

const sb = makeFixture("channel");
fs.writeFileSync(path.join(sb.clone, "setup.sh"), "#!/bin/bash\nexit 0\n", { mode: 0o755 });
fs.mkdirSync(sb.bin, { recursive: true });
for (const name of ["ohmyai", "oh-my-ai"]) fs.symlinkSync(path.join(sb.clone, "scripts", "oh-my-ai.mjs"), path.join(sb.bin, name));

const config = path.join(sb.cfg, "oh-my-ai", "config.json");
const head = git(sb.clone, ["rev-parse", "HEAD"]);
const resolve = (repoRoot = sb.clone) => resolveUpdateChannel({ repoRoot, env: envFor(sb) });
const setChannel = value => cli(sb, ["config", "set", "update.channel", value]);
const doctor = (...args) => cli(sb, ["doctor", ...args]);
// doctor 출력에서 채널 절만 떼고, 나머지도 함께 돌려준다.
function split(stdout) {
  const start = stdout.indexOf("=== 업데이트 채널");
  const end = stdout.indexOf("\n\n", start);
  assert.ok(start >= 0 && end > start, "채널 절이 없음");
  return { section: stdout.slice(start, end), rest: stdout.slice(0, start) + stdout.slice(end + 2) };
}
// 원격 브랜치를 옮기고 로컬이 받게 한다(임시 bare 저장소).
function publish(sha, branch) {
  git(sb.remote, ["fetch", "-q", sb.clone, `+${sha}:refs/heads/${branch}`]);
  git(sb.clone, ["fetch", "-q", "origin"]);
}
const emptyTree = git(sb.clone, ["hash-object", "-w", "-t", "tree", "/dev/null"]);
const unrelated = git(sb.clone, ["commit-tree", emptyTree, "-m", "채널 기능이 없는 이력"]);
const newer = git(sb.clone, ["commit-tree", `${head}^{tree}`, "-p", head, "-m", "다음 버전"]);
// 커밋 번호로 바로 받을 수 있게 한다(이름 없는 커밋).
git(sb.clone, ["config", "uploadpack.allowAnySHA1InWant", "true"]);

const unset = doctor("--strict");

test("미설정: 채널을 추측하지 않고, 설치 SHA 만 보여 주며 경고하지 않는다", () => {
  const r = resolve();
  assert.deepEqual([r.channel, r.state, r.ref, r.headSha, r.configError], [null, "unset", null, head, null]);
  assert.equal(unset.status, 0, unset.stderr);
  const { section } = split(unset.stdout);
  assert.match(section, /채널 +미설정/);
  assert.ok(section.includes(head.slice(0, 12)));
  assert.doesNotMatch(section, /WARN/);
  assert.equal(cli(sb, ["config", "get", "update.channel"]).stdout.trim(), "null");
  assert.doesNotMatch(cli(sb, ["config", "list"]).stdout, /update\.channel/);
  assert.equal(fs.existsSync(config), false);
});

test("잘못된 값은 저장을 거부하고 기존 파일을 그대로 둔다", () => {
  assert.equal(setChannel("main").status, 2);
  assert.equal(fs.existsSync(config), false);
  assert.equal(setChannel("dev").status, 0);
  const before = fs.readFileSync(config, "utf8");
  for (const bad of ["DEV", "", "null", "origin/dev"]) assert.equal(setChannel(bad).status, 2, bad);
  assert.equal(fs.readFileSync(config, "utf8"), before);
  assert.equal(cli(sb, ["config", "get", "update.channel"]).stdout.trim(), '"dev"');
});

test("ref 없음: 확인 못 함으로 구분하고 준비됨으로 보지 않는다", () => {
  for (const channel of ["dev", "prod"]) {
    setChannel(channel);
    const r = resolve();
    assert.deepEqual([r.channel, r.state, r.refSha], [channel, "unknown", null]);
  }
  const { section } = split(doctor().stdout);
  assert.match(section, /WARN +확인 못 함: 로컬에 origin\/main/);
  assert.doesNotMatch(section, /준비되지 않음/);
});

test("dev: origin/dev 기준. 같거나 이전 버전이면 정상이다", () => {
  setChannel("dev");
  publish(head, "dev");
  let r = resolve();
  assert.deepEqual([r.state, r.branch, r.ref, r.refSha, r.installed], ["ready", "dev", "origin/dev", head, "same"]);
  publish(newer, "dev");
  r = resolve();
  assert.deepEqual([r.state, r.refSha, r.installed], ["ready", newer, "behind"]);
  assert.doesNotMatch(split(doctor().stdout).section, /WARN/);
});

test("dev 인데 설치본이 dev 이력이 아니면 두 SHA 와 WARN. 다른 출력과 strict 종료 코드는 그대로다", () => {
  setChannel("dev");
  publish(unrelated, "dev");
  assert.equal(resolve().installed, "mismatch");
  const r = doctor("--strict");
  assert.equal(r.status, unset.status);
  const { section, rest } = split(r.stdout);
  assert.match(section, /WARN +채널과 설치본이 다름/);
  assert.ok(section.includes(head.slice(0, 12)) && section.includes(unrelated.slice(0, 12)));
  assert.equal(rest, split(unset.stdout).rest);
});

test("prod: origin/main 에 채널 기능이 없으면 준비되지 않음, 들어오면 준비됨", () => {
  setChannel("prod");
  publish(unrelated, "main");
  assert.equal(resolve().state, "not-ready");
  const r = doctor("--strict");
  assert.equal(r.status, unset.status);
  assert.match(split(r.stdout).section, /WARN +PROD는 아직 준비되지 않음/);

  assert.ok(fs.existsSync(path.join(sb.clone, CHANNEL_MARKER)));
  publish(head, "main");
  const ready = resolve();
  assert.deepEqual([ready.state, ready.branch, ready.ref, ready.refSha, ready.installed], ["ready", "main", "origin/main", head, "same"]);
  assert.doesNotMatch(split(doctor().stdout).section, /WARN/);
});

test("doctor 는 마지막 자동 갱신 결과를 한 줄로 보여 주고, 실패여도 종료 코드는 그대로다", () => {
  assert.match(split(unset.stdout).section, /자동 갱신 결과 기록 없음/);
  const env = envFor(sb);
  const file = path.join(env.XDG_STATE_HOME || path.join(env.HOME, ".local", "state"), "oh-my-ai", "auto-update-state.json");
  assert.ok(file.startsWith(root), "임시 폴더 안이어야 한다");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const at = "2026-12-01T00:00:00.000Z";
  fs.writeFileSync(file, JSON.stringify({
    checkout_sha: head, installed_sha: head, install_status: "succeeded",
    last_update_result: { result: "remote_unknown", at, from_sha: head, to_sha: head, channel: "dev", reinstalled: true, reason: "원격\n실패" },
  }));
  const r = doctor("--strict");
  assert.equal(r.status, unset.status);
  assert.ok(split(r.stdout).section.includes(`자동 갱신 결과 WARN 원격을 확인하지 못함(같은 버전을 다시 설치함) · ${at} · 설치 SHA ${head.slice(0, 12)} · 원인: 원격 실패`));
  fs.rmSync(file);
});

test("깨진 설정: 미설정과 같게 보고 WARN. 파일과 종료 코드는 그대로다", () => {
  for (const body of ["{broken", '{"update":{"channel":"main"}}']) {
    fs.writeFileSync(config, body);
    const r = resolve();
    assert.deepEqual([r.channel, r.state], [null, "unset"]);
    assert.ok(r.configError);
    const d = doctor("--strict");
    assert.equal(d.status, unset.status);
    const { section } = split(d.stdout);
    assert.match(section, /채널 +미설정/);
    assert.match(section, /WARN +설정 파일을 읽지 못해/);
    assert.equal(fs.readFileSync(config, "utf8"), body);
  }
});

test("이력을 일부만 받은 클론은 불일치로 단정하지 않고, git 이 아닌 폴더는 바깥 저장소를 읽지 않는다", () => {
  fs.rmSync(config);
  setChannel("dev");
  publish(newer, "dev");
  const shallow = path.join(sb.base, "shallow");
  git(sb.base, ["clone", "-q", "--depth", "1", "--no-single-branch", `file://${sb.remote}`, shallow]);
  git(shallow, ["checkout", "-q", "--detach", "origin/dev"]);
  git(shallow, ["update-ref", "refs/remotes/origin/dev", unrelatedIn(shallow)]);
  const r = resolve(shallow);
  assert.deepEqual([r.state, r.installed], ["ready", "unknown"]);
  const inner = resolve(path.join(sb.clone, "docs"));
  assert.deepEqual([inner.state, inner.headSha], ["unknown", null]);
});

function unrelatedIn(dir) {
  return git(dir, ["commit-tree", git(dir, ["hash-object", "-w", "-t", "tree", "/dev/null"]), "-m", "다른 이력"]);
}

finish("update-channel");
