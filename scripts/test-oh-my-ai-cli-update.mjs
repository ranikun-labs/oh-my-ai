#!/usr/bin/env node
// ohmyai / oh-my-ai 파사드 테스트: update 확인·적용·거부와 기준 ref 선택.
// update --apply 는 실제 설치 단계(shared·Core 링크·doctor)까지 실행해 1회에 수 초 걸린다. 러너의 파일별 300초 제한에
// 여유를 두려고 test-oh-my-ai-cli.mjs 에서 그대로 옮겼다. 경로는 모두 임시 디렉터리 안이고 네트워크를 쓰지 않는다.

import {
  assert, spawnSync, fs, path, test, cli, git, makeFixture, pushPeerCommit, finish,
} from "./lib/oh-my-ai-cli-test-kit.mjs";

test("update: behind is reported; clean fast-forward applies", () => {
  const sb = makeFixture("update-behind");
  pushPeerCommit(sb, "peer-behind.txt", "x\n");
  const check = cli(sb, ["update"]);
  assert.equal(check.status, 0, check.stderr);
  assert.match(check.stdout, /ahead 0 · behind 1 · dirty no → behind/);
  assert.notEqual(git(sb.clone, ["rev-parse", "HEAD"]), git(sb.clone, ["rev-parse", "origin/master"]));

  const apply = cli(sb, ["update", "--apply"], { CODEX_DIR: sb.codex });
  assert.equal(apply.status, 0, `${apply.stdout}\n${apply.stderr}`);
  assert.equal(git(sb.clone, ["rev-parse", "HEAD"]), git(sb.clone, ["rev-parse", "origin/master"]));
  assert.ok(fs.existsSync(path.join(sb.clone, "peer-behind.txt")));
});

test("update: the policy line shows whether automatic update really runs", () => {
  const sb = makeFixture("update-policy-line");
  assert.equal(cli(sb, ["config", "set", "update.policy", "AUTO"]).status, 0);
  const noCi = { CI: "", GITHUB_ACTIONS: "", GITLAB_CI: "", BUILDKITE: "", JENKINS_URL: "" };
  const off = cli(sb, ["update"], { OH_MY_AI_AUTO_UPDATE: "", ...noCi }).stdout;
  assert.match(off, /update\.policy=AUTO \(새 세션의 자동 갱신: 자동 · 자동 실행 동작 안 함\(실행 스위치/);
  assert.match(cli(sb, ["update"], { OH_MY_AI_AUTO_UPDATE: "1", ...noCi }).stdout, /update\.policy=AUTO \(새 세션의 자동 갱신: 자동 · 자동 실행 동작함\)/);
});

test("update: dirty refuses --apply and keeps HEAD", () => {
  const sb = makeFixture("update-dirty");
  pushPeerCommit(sb, "peer-dirty.txt", "x\n");
  fs.appendFileSync(path.join(sb.clone, "README.md"), "\nlocal edit\n");
  const check = cli(sb, ["update"]);
  assert.match(check.stdout, /dirty yes/);
  const head = git(sb.clone, ["rev-parse", "HEAD"]);
  const apply = cli(sb, ["update", "--apply"]);
  assert.equal(apply.status, 1);
  assert.match(apply.stderr, /dirty/);
  assert.equal(git(sb.clone, ["rev-parse", "HEAD"]), head);
});

test("update: diverged refuses --apply and keeps HEAD", () => {
  const sb = makeFixture("update-diverged");
  pushPeerCommit(sb, "peer-div.txt", "x\n");
  fs.writeFileSync(path.join(sb.clone, "local-div.txt"), "y\n");
  git(sb.clone, ["add", "local-div.txt"]);
  git(sb.clone, ["commit", "-q", "-m", "local"]);
  const check = cli(sb, ["update"]);
  assert.match(check.stdout, /ahead 1 · behind 1 · dirty no → diverged/);
  const head = git(sb.clone, ["rev-parse", "HEAD"]);
  const apply = cli(sb, ["update", "--apply"]);
  assert.equal(apply.status, 1);
  assert.match(apply.stderr, /diverged/);
  assert.equal(git(sb.clone, ["rev-parse", "HEAD"]), head);
});

test("update: unreachable remote fails without changes", () => {
  const sb = makeFixture("update-nofetch");
  git(sb.clone, ["remote", "set-url", "origin", path.join(sb.base, "missing.git")]);
  const r = cli(sb, ["update"]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /fetch failed/);
});

// RPL-612: 기본 기준 ref 는 현재 브랜치의 upstream(origin/dev|main|master)을 따른다. --ref 는 항상 우선.
// 원격에 dev 를 만들고 로컬 dev 를 origin/dev 로 추적하게 한다.
function devFixture(name) {
  const sb = makeFixture(name);
  git(sb.clone, ["push", "-q", "origin", "HEAD:refs/heads/dev"]);
  git(sb.clone, ["fetch", "-q", "origin"]);
  git(sb.clone, ["checkout", "-q", "-B", "dev", "--track", "origin/dev"]);
  return sb;
}

function pushPeerToBranch(sb, branch, file, text) {
  const peer = path.join(sb.base, `peer-${Math.random().toString(36).slice(2)}`);
  spawnSync("git", ["clone", "-q", "-b", branch, sb.remote, peer], { encoding: "utf8" });
  fs.writeFileSync(path.join(peer, file), text);
  git(peer, ["add", file]);
  git(peer, ["commit", "-q", "-m", `peer ${file}`]);
  git(peer, ["push", "-q", "origin", `HEAD:${branch}`]);
}

test("RPL-612 update: dev upstream 이면 origin/dev 와 비교하고 clean fast-forward 로 dev 를 따른다", () => {
  const sb = devFixture("update-dev-upstream");
  pushPeerToBranch(sb, "dev", "peer-dev.txt", "x\n");
  const check = cli(sb, ["update"]);
  assert.equal(check.status, 0, check.stderr);
  assert.match(check.stdout, /ref\s+origin\/dev \(fetched from origin\)/);
  assert.match(check.stdout, /basis\s+.*upstream origin\/dev/);
  assert.match(check.stdout, /ahead 0 · behind 1 · dirty no → behind/);
  const apply = cli(sb, ["update", "--apply"], { CODEX_DIR: sb.codex });
  assert.equal(apply.status, 0, `${apply.stdout}\n${apply.stderr}`);
  assert.equal(git(sb.clone, ["rev-parse", "HEAD"]), git(sb.clone, ["rev-parse", "origin/dev"]));
  assert.ok(fs.existsSync(path.join(sb.clone, "peer-dev.txt")));
});

test("RPL-612 update: master upstream 은 기존처럼 origin/master 를 쓴다(근거 줄 포함)", () => {
  const sb = makeFixture("update-master-upstream");
  pushPeerCommit(sb, "peer-m.txt", "x\n");
  const check = cli(sb, ["update"]);
  assert.equal(check.status, 0, check.stderr);
  assert.match(check.stdout, /ref\s+origin\/master/);
  assert.match(check.stdout, /basis\s+.*upstream origin\/master/);
  assert.match(check.stdout, /behind 1 · dirty no → behind/);
});

test("RPL-612 update: detached HEAD 는 origin/master 를 유지하고 이유를 한 줄 출력한다", () => {
  const sb = makeFixture("update-detached");
  git(sb.clone, ["checkout", "-q", "--detach"]);
  const check = cli(sb, ["update"]);
  assert.equal(check.status, 0, check.stderr);
  assert.match(check.stdout, /ref\s+origin\/master/);
  assert.match(check.stdout, /basis\s+.*detached HEAD/);
});

test("RPL-612 update: upstream 없음은 origin/master 를 유지하고 이유를 출력한다", () => {
  const sb = makeFixture("update-no-upstream");
  git(sb.clone, ["branch", "-q", "--unset-upstream"]);
  const check = cli(sb, ["update"]);
  assert.equal(check.status, 0, check.stderr);
  assert.match(check.stdout, /ref\s+origin\/master/);
  assert.match(check.stdout, /basis\s+.*upstream 없음/);
});

test("RPL-612 update: origin 이 아닌 원격 upstream 은 추측하지 않고 origin/master 를 유지한다", () => {
  const sb = devFixture("update-other-remote");
  git(sb.clone, ["remote", "add", "mirror", sb.remote]);
  git(sb.clone, ["fetch", "-q", "mirror"]);
  git(sb.clone, ["branch", "-q", "--set-upstream-to=mirror/dev", "dev"]);
  const check = cli(sb, ["update"]);
  assert.equal(check.status, 0, check.stderr);
  assert.match(check.stdout, /ref\s+origin\/master/);
  assert.match(check.stdout, /basis\s+.*origin이 아닌 원격/);
});

test("RPL-612 update: 로컬 dev 가 origin/master 를 추적하면 dev 기준으로 고르지 않는다(이름 불일치)", () => {
  const sb = devFixture("update-name-mismatch");
  git(sb.clone, ["branch", "-q", "--set-upstream-to=origin/master", "dev"]);
  const check = cli(sb, ["update"]);
  assert.equal(check.status, 0, check.stderr);
  assert.match(check.stdout, /ref\s+origin\/master/);
  assert.match(check.stdout, /basis\s+.*이름이 다름/);
});

test("RPL-612 update: --ref 는 upstream 보다 우선한다", () => {
  const sb = devFixture("update-ref-priority");
  const check = cli(sb, ["update", "--ref", "origin/master"]);
  assert.equal(check.status, 0, check.stderr);
  assert.match(check.stdout, /ref\s+origin\/master/);
  assert.match(check.stdout, /basis\s+--ref 명시값/);
});

test("RPL-612 update: 기능 브랜치 upstream 은 origin/master 로 비교하고 --apply 는 기존 가드로 거부된다", () => {
  const sb = makeFixture("update-feature-upstream");
  git(sb.clone, ["checkout", "-q", "-b", "feature/y"]);
  git(sb.clone, ["push", "-q", "-u", "origin", "feature/y"]);
  const head = git(sb.clone, ["rev-parse", "HEAD"]);
  const check = cli(sb, ["update"]);
  assert.equal(check.status, 0, check.stderr);
  assert.match(check.stdout, /ref\s+origin\/master/);
  assert.match(check.stdout, /basis\s+.*기능 브랜치/);
  const apply = cli(sb, ["update", "--apply"]);
  assert.equal(apply.status, 1);
  assert.match(apply.stderr, /non-default branch "feature\/y"/);
  assert.equal(git(sb.clone, ["rev-parse", "HEAD"]), head);
});

test("RPL-612 update --apply: dev upstream 이어도 dirty 트리는 거부하고 HEAD 를 보존한다", () => {
  const sb = devFixture("update-dev-dirty");
  pushPeerToBranch(sb, "dev", "peer-dev-dirty.txt", "x\n");
  fs.appendFileSync(path.join(sb.clone, "README.md"), "\nlocal edit\n");
  const head = git(sb.clone, ["rev-parse", "HEAD"]);
  const apply = cli(sb, ["update", "--apply"]);
  assert.equal(apply.status, 1);
  assert.match(apply.stderr, /dirty/);
  assert.equal(git(sb.clone, ["rev-parse", "HEAD"]), head);
});

test("RPL-612 update --apply: dev upstream 과 갈라지면(비 fast-forward) 거부하고 HEAD 를 보존한다", () => {
  const sb = devFixture("update-dev-diverged");
  pushPeerToBranch(sb, "dev", "peer-dev-div.txt", "x\n");
  fs.writeFileSync(path.join(sb.clone, "local-dev-div.txt"), "y\n");
  git(sb.clone, ["add", "local-dev-div.txt"]);
  git(sb.clone, ["commit", "-q", "-m", "local dev"]);
  const head = git(sb.clone, ["rev-parse", "HEAD"]);
  const apply = cli(sb, ["update", "--apply"]);
  assert.equal(apply.status, 1);
  assert.match(apply.stderr, /diverged/);
  assert.equal(git(sb.clone, ["rev-parse", "HEAD"]), head);
});

test("update --apply: refuses on a non-default branch unless --ref names it", () => {
  const sb = makeFixture("update-branch");
  git(sb.clone, ["checkout", "-q", "-b", "feature/x"]);
  git(sb.clone, ["push", "-q", "origin", "feature/x"]);
  const head = git(sb.clone, ["rev-parse", "HEAD"]);
  const refused = cli(sb, ["update", "--apply"]);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /non-default branch "feature\/x"/);
  assert.equal(git(sb.clone, ["rev-parse", "HEAD"]), head);
  const wrongRef = cli(sb, ["update", "--apply", "--ref", "origin/master"]);
  assert.equal(wrongRef.status, 1);
  assert.match(wrongRef.stderr, /non-default branch/);
  const matched = cli(sb, ["update", "--apply", "--ref", "origin/feature/x"], { CODEX_DIR: sb.codex });
  assert.equal(matched.status, 0, `${matched.stdout}\n${matched.stderr}`);
  assert.match(matched.stdout, /nothing to fast-forward/);
});

test("update --apply: refuses while another worktree has uncommitted changes; --force-worktrees overrides", () => {
  const sb = makeFixture("update-worktree");
  pushPeerCommit(sb, "peer-wt.txt", "x\n");
  const wt = path.join(sb.base, "writer-wt");
  git(sb.clone, ["worktree", "add", "-q", "-b", "writer", wt]);
  fs.writeFileSync(path.join(wt, "wip.txt"), "in progress\n");
  const head = git(sb.clone, ["rev-parse", "HEAD"]);

  const check = cli(sb, ["update"]);
  assert.equal(check.status, 0, check.stderr);
  assert.match(check.stdout, /1 other worktree\(s\) have uncommitted changes/);

  const refused = cli(sb, ["update", "--apply"], { CODEX_DIR: sb.codex });
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /uncommitted changes/);
  assert.match(refused.stderr, /writer-wt/);
  assert.equal(git(sb.clone, ["rev-parse", "HEAD"]), head);

  const forced = cli(sb, ["update", "--apply", "--force-worktrees"], { CODEX_DIR: sb.codex });
  assert.equal(forced.status, 0, `${forced.stdout}\n${forced.stderr}`);
  assert.match(forced.stdout, /warning: --force-worktrees set/);
  assert.equal(git(sb.clone, ["rev-parse", "HEAD"]), git(sb.clone, ["rev-parse", "origin/master"]));
});

test("RPL-612 update: main upstream 은 origin/main 을 따른다(근거 줄 포함)", () => {
  const sb = makeFixture("update-main-upstream");
  git(sb.clone, ["push", "-q", "origin", "HEAD:refs/heads/main"]);
  git(sb.clone, ["fetch", "-q", "origin"]);
  git(sb.clone, ["checkout", "-q", "-B", "main", "--track", "origin/main"]);
  pushPeerToBranch(sb, "main", "peer-main.txt", "x\n");
  const check = cli(sb, ["update"]);
  assert.equal(check.status, 0, check.stderr);
  assert.match(check.stdout, /ref\s+origin\/main \(fetched from origin\)/);
  assert.match(check.stdout, /basis\s+.*upstream origin\/main/);
  assert.match(check.stdout, /ahead 0 · behind 1 · dirty no → behind/);
});

// RPL-612 후속: 원격에서 기준 브랜치가 삭제돼도 로컬 추적 ref(옛 기록)는 남는다. 그것으로 "최신"이라 말하지 않는다.
test("RPL-612 후속 update: 원격에서 기준 브랜치가 삭제되면 확인 불가로 끝내고 아무것도 옮기지 않는다", () => {
  const sb = devFixture("update-remote-deleted");
  git(sb.clone, ["--git-dir", sb.remote, "update-ref", "-d", "refs/heads/dev"]);
  const head = git(sb.clone, ["rev-parse", "HEAD"]);
  const check = cli(sb, ["update"]);
  assert.equal(check.status, 1, `${check.stdout}\n${check.stderr}`);
  assert.match(check.stderr, /확인 불가/);
  assert.match(check.stderr, /브랜치 dev/);
  assert.doesNotMatch(check.stdout, /up-to-date|최신/);
  const apply = cli(sb, ["update", "--apply"], { CODEX_DIR: sb.codex });
  assert.equal(apply.status, 1);
  assert.equal(git(sb.clone, ["rev-parse", "HEAD"]), head);
});

test("RPL-612 후속 update: 기준 확인은 전체 --prune 을 쓰지 않아 다른 원격 추적 ref 를 지우지 않는다", () => {
  const sb = devFixture("update-no-prune");
  git(sb.clone, ["push", "-q", "origin", "HEAD:refs/heads/side"]);
  git(sb.clone, ["fetch", "-q", "origin"]);
  git(sb.clone, ["--git-dir", sb.remote, "update-ref", "-d", "refs/heads/side"]);
  const check = cli(sb, ["update"]);
  assert.equal(check.status, 0, check.stderr);
  assert.equal(git(sb.clone, ["rev-parse", "--verify", "--quiet", "refs/remotes/origin/side"]).length > 0, true, "옛 추적 ref 는 사용자 환경이므로 남아 있어야 한다");
});

test("RPL-612 후속 update: --ref SHA 는 원격 브랜치 존재 확인 없이 기존대로 동작한다", () => {
  const sb = devFixture("update-ref-sha");
  const sha = git(sb.clone, ["rev-parse", "origin/master"]);
  const r = cli(sb, ["update", "--ref", sha]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, new RegExp(`ref\\s+${sha} \\(fetched from origin\\)`));
});

finish("oh-my-ai cli tests (update)");
