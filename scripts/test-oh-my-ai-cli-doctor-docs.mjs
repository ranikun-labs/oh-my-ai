#!/usr/bin/env node
// ohmyai / oh-my-ai 파사드 테스트: doctor 의 지식 문서 연결 점검(RPL-608).
// doctor 1회가 실제 setup.sh 점검 때문에 수 초 걸려, 러너의 파일별 300초 제한에 여유를 두려고 파일을 나눴다.
// 경로는 모두 임시 디렉터리 안이고 네트워크를 쓰지 않는다(test-oh-my-ai-cli-doctor-install.mjs 와 같다).

import { assert, fs, path, test, cli, envFor, git, makeFixture, finish } from "./lib/oh-my-ai-cli-test-kit.mjs";

// RPL-608: 설치가 정상이어도 docs 클론이 없으면 조회는 0건이다. doctor 가 상태를 구분해 알리되 받거나 종료 코드를 바꾸지 않는다.

// 이 파일의 시험은 모두 같은 HOME·복사본을 쓴다. 바뀌는 것은 문서 폴더(docs-root)와 저장소 목록뿐이다.
// setup.sh 점검은 문서 폴더를 읽지 않으므로(아래 단정) 인자별로 진짜를 한 번만 실행하고, 그 출력과 종료 코드를 다시 낸다.
const sb = makeFixture("doctor-docs");
const setup = path.join(sb.clone, "setup.sh");
assert.doesNotMatch(fs.readFileSync(setup, "utf8"), /OHMYAI_DOCS_ROOT|OHMYAI_KNOWLEDGE_REPO_CONFIG|docs-root/, "setup.sh 가 문서 폴더를 읽으면 결과를 다시 쓰면 안 된다");
fs.renameSync(setup, path.join(sb.clone, "setup-real.sh"));
fs.writeFileSync(setup, `#!/bin/bash
c='${sb.base}/setup-result'"$(printf '%s' "$*" | tr ' ' '_')"
if [ ! -f "$c.status" ]; then
  bash "$(dirname "$0")/setup-real.sh" "$@" >"$c.out" 2>"$c.err"
  echo $? >"$c.status"
fi
cat "$c.out"
cat "$c.err" >&2
exit "$(cat "$c.status")"
`, { mode: 0o755 });

// git 호출을 기록하고 실제 git 으로 넘긴다. DOCS_GIT_FAIL 이 있으면 docs 폴더 대상 호출만 실패시킨다.
const stub = path.join(sb.base, "stub");
const log = path.join(sb.base, "git.log");
fs.mkdirSync(stub);
const basePath = envFor(sb).PATH;
const realGit = basePath.split(path.delimiter).map(d => path.join(d, "git")).find(p => fs.existsSync(p));
fs.writeFileSync(path.join(stub, "git"), `#!/bin/sh
echo "$*" >> '${log}'
case "$DOCS_GIT_FAIL:$*" in
  1:*docs-root*) echo "fatal: cannot use https://user:s3cret@example.com/x" >&2; exit 128;;
  kill:*docs-root*) kill -9 $$;;
  hang:*docs-root*) exec sleep 12;;
esac
exec '${realGit}' "$@"
`, { mode: 0o755 });

function docsFixture(name, ids) {
  const base = path.join(sb.base, name);
  const docs = path.join(base, "docs-root");
  fs.mkdirSync(docs, { recursive: true });
  const file = path.join(base, "repos.json");
  fs.writeFileSync(file, JSON.stringify({ repos: ids.map(id => ({ id, about: `${id} 설명`, remote: `https://example.com/o/${id}`, branch: "main" })) }));
  const run = (args = [], extra = {}) => cli(sb, ["doctor", ...args], { OHMYAI_DOCS_ROOT: docs, OHMYAI_KNOWLEDGE_REPO_CONFIG: file, PATH: `${stub}${path.delimiter}${basePath}`, ...extra });
  // 실제 clone 과 같은 모양: origin 주소와, 다 받은 경우에만 origin/main 이 있다.
  const clone = (id, { remote = `https://example.com/o/${id}`, full = true } = {}) => {
    const dir = path.join(docs, id);
    fs.mkdirSync(dir);
    git(dir, ["init", "-q"]);
    if (remote) git(dir, ["remote", "add", "origin", remote]);
    if (full) {
      git(dir, ["commit", "-q", "--allow-empty", "-m", "x"]);
      git(dir, ["update-ref", "refs/remotes/origin/main", "HEAD"]);
    }
    return dir;
  };
  const noNetwork = () => assert.doesNotMatch(fs.readFileSync(log, "utf8"), /(^|\s)(clone|fetch|pull|ls-remote|submodule)(\s|$)/m);
  return { docs, run, clone, noNetwork };
}

test("doctor: 문서 연결을 0/N·일부·전부로 구분하고, 받거나 종료 코드를 바꾸지 않는다", () => {
  const { docs, run, clone, noNetwork } = docsFixture("doctor-docs-root", ["docs-a", "docs-b"]);
  const none = run();
  assert.match(none.stdout, /지식 문서 연결 \(설치됨 ≠ 문서에 닿음\)/);
  assert.match(none.stdout, /연결 안 됨 \(0\/2/);
  assert.match(none.stdout, /연결됨 0 · 다른 저장소 0 · 받다가 끊김 0 · 없음 2\n/);
  assert.ok(none.stdout.includes(`git clone -- 'https://example.com/o/docs-a' '${docs}/docs-a'`), none.stdout);
  assert.match(none.stdout, /환경 변수 OHMYAI_DOCS_ROOT 로 지정/);
  assert.doesNotMatch(none.stdout, /--root/, "doctor 는 --root 를 받지 않는다");
  assert.deepEqual(fs.readdirSync(docs), [], "doctor 가 스스로 받으면 안 된다");

  // 주소 비교는 resolve 와 같다: 프로토콜·.git·대소문자가 달라도 같은 저장소다.
  clone("docs-a", { remote: "git@example.com:O/docs-a.git" });
  const some = run();
  assert.match(some.stdout, /일부만 연결됨 \(1\/2/);
  assert.doesNotMatch(some.stdout, /git clone -- 'https:\/\/example\.com\/o\/docs-a'/);

  fs.mkdirSync(path.join(docs, "docs-b"));
  assert.match(run().stdout, /일부만 연결됨 \(1\/2[\s\S]*git 클론이 아님: docs-b/);
  fs.rmdirSync(path.join(docs, "docs-b"));

  clone("docs-b");
  const all = run();
  assert.match(all.stdout, /모두 연결됨 \(2\/2/);
  assert.doesNotMatch(all.stdout, /받는 명령/);
  assert.equal(none.status, all.status, "문서 연결 여부는 종료 코드에 영향을 주지 않는다");
  noNetwork();
});

test("doctor: 이름만 같은 다른 저장소는 연결로 세지 않고, 주소의 인증 정보를 내지 않는다", () => {
  const { run, clone, noNetwork } = docsFixture("doctor-docs-other", ["docs-a", "docs-b", "docs-c"]);
  clone("docs-a", { remote: "https://user:s3cret@example.com/fork/docs-a?token=s3cret" });
  clone("docs-b", { remote: "https://user:p@s3cret@example.com/fork/docs-b" });
  clone("docs-c", { remote: null });
  const r = run();
  assert.match(r.stdout, /연결 안 됨 \(0\/3/);
  assert.match(r.stdout, /연결됨 0 · 다른 저장소 3 · 받다가 끊김 0 · 없음 0\n/);
  assert.ok(r.stdout.includes("다른 저장소: docs-a (기대: https://example.com/o/docs-a / 실제: https://example.com/fork/docs-a)"), r.stdout);
  assert.match(r.stdout, /다른 저장소: docs-c \(.*실제: 없음\)/);
  assert.doesNotMatch(r.stdout + r.stderr, /s3cret/);
  assert.match(r.stdout, /필요한 자료가 있는지 먼저 직접 확인/);
  assert.doesNotMatch(r.stdout, /rm -/);
  noNetwork();
});

test("doctor: 자르기 전 주소에 인증 정보가 섞이면 숨기고, 정상 주소는 그대로 보인다", () => {
  const remotes = {
    "docs-a": "https://user:LEAK4/a?b@github.com/x/pq",
    "docs-b": "user:LEAK5@github.com/x/scpw",
    "docs-c": "git@github.com:x/ssh.git",
    "docs-d": "https://github.com/x/plain",
    "docs-e": "https://x-access-token:LEAK6@github.com/x/token.git",
  };
  const { run, clone } = docsFixture("doctor-docs-redact", Object.keys(remotes));
  for (const [id, remote] of Object.entries(remotes)) clone(id, { remote });
  const r = run();
  assert.doesNotMatch(r.stdout + r.stderr, /LEAK/);
  assert.equal(r.stdout.match(/실제: \(인증 정보가 섞여/g)?.length, 2, r.stdout);
  for (const shown of ["git@github.com:x/ssh.git", "https://github.com/x/plain", "https://github.com/x/token.git"]) assert.ok(r.stdout.includes(`실제: ${shown})`), r.stdout);
});

test("doctor: git 이 멈춰도 저장소 수만큼 기다리지 않고 확인 못 함으로 알린다", () => {
  const ids = ["docs-a", "docs-b", "docs-c", "docs-d"];
  const { run, clone } = docsFixture("doctor-docs-hang", ids);
  for (const id of ids) clone(id);
  const timed = extra => { const t = Date.now(); const r = run([], extra); return { r, ms: Date.now() - t }; };
  const base = timed({});
  const hung = timed({ DOCS_GIT_FAIL: "hang" });
  assert.match(hung.r.stdout, /연결됨 0 .* 확인 못 함 4\n/);
  assert.match(hung.r.stdout, /확인 못 함: docs-a \(git 이 5초 안에 끝나지 않음\)/);
  assert.equal(hung.r.status, base.r.status);
  assert.ok(hung.ms - base.ms < 10000, `멈춘 git 때문에 ${hung.ms - base.ms}ms 더 걸렸다`);
});

test("doctor: 섞인 네 상태를 나눠 세고, 종료 코드와 --strict 결과는 그대로다", () => {
  const { docs, run, clone, noNetwork } = docsFixture("doctor-docs-mixed", ["docs-a", "docs-b", "docs-c", "docs-d"]);
  const before = [run().status, run(["--strict"]).status];
  clone("docs-a");
  clone("docs-b", { remote: "https://example.com/other/docs-b" });
  const cut = clone("docs-c", { full: false });
  const r = run();
  assert.match(r.stdout, /일부만 연결됨 \(1\/4/);
  assert.match(r.stdout, /연결됨 1 · 다른 저장소 1 · 받다가 끊김 1 · 없음 1\n/);
  assert.match(r.stdout, /받다가 끊김: docs-c \(origin\/main 없음\)/);
  assert.match(r.stdout, /already exists 로 실패한다/);
  assert.match(r.stdout, /클론 없음 \(1\/4\): docs-d/);
  assert.doesNotMatch(r.stdout, /rm -|--root/);
  assert.deepEqual([r.status, run(["--strict"]).status], before);
  assert.deepEqual(fs.readdirSync(docs), ["docs-a", "docs-b", "docs-c"]);
  assert.ok(fs.existsSync(path.join(cut, ".git")), "doctor 는 폴더를 지우지 않는다");
  noNetwork();
});

test("doctor: git 실행이 실패하면 연결로 세지 않고 확인 못 함으로 알린다", () => {
  const { run, clone } = docsFixture("doctor-docs-gitfail", ["docs-a"]);
  clone("docs-a");
  const ok = run();
  assert.match(ok.stdout, /모두 연결됨 \(1\/1/);
  for (const mode of ["1", "kill"]) {
    const r = run([], { DOCS_GIT_FAIL: mode });
    assert.match(r.stdout, /연결 안 됨 \(0\/1/);
    assert.match(r.stdout, /없음 0 · 확인 못 함 1\n/);
    assert.match(r.stdout, /확인 못 함: docs-a \(/);
    assert.doesNotMatch(r.stdout, /s3cret/);
    assert.equal(r.status, ok.status);
  }
});

finish("oh-my-ai cli tests (doctor docs)");
