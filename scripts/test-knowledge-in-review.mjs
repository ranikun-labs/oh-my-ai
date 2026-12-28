#!/usr/bin/env node
// RPL-608 DEV 채널 "검토 중" 표시 시험. 문서 저장소 dev 의 내용이 main 유효 판정을 바꾸지 않는지 확인한다.
// 임시 bare 원격·클론·설정 폴더만 쓴다(네트워크 없음). CLI 진입점(runFacade)부터 끝까지 실행한다.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLI = path.join(repoRoot, "scripts", "oh-my-ai.mjs");
const FACADE = pathToFileURL(path.join(repoRoot, "scripts", "lib", "oh-my-ai-facade.mjs")).href;
const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "knowledge-in-review-test-")));
let failed = 0;

function git(cwd, args) {
  const r = spawnSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.com", "-C", cwd, ...args], { encoding: "utf8" });
  assert.equal(r.status, 0, `git ${args.join(" ")} failed: ${r.stderr}`);
  return r.stdout.trim();
}
function test(name, fn) {
  try {
    fn();
    console.log(`PASS ${name}`);
  } catch (e) {
    failed += 1;
    console.log(`FAIL ${name}\n${e.stack}`);
  }
}
const doc = (id, status, title, body = "본문", extra = []) => ["---", `id: ${id}`, "type: adr", `status: ${status}`, ...extra, "---", `# ${title}`, "", body, ""].join("\n");

// 하네스 설치본 대역: 채널 판정(resolveUpdateChannel)에 필요한 origin/dev 만 가진 저장소.
function makeHarness(name, withDev) {
  const dir = path.join(base, name);
  fs.mkdirSync(dir);
  git(dir, ["init", "-q", "-b", "dev"]);
  git(dir, ["commit", "-q", "--allow-empty", "-m", "harness"]);
  if (withDev) git(dir, ["update-ref", "refs/remotes/origin/dev", "HEAD"]);
  return dir;
}
const harness = makeHarness("harness", true);
const harnessNoDev = makeHarness("harness-no-dev", false);
function configDir(name, content) {
  const dir = path.join(base, `cfg-${name}`, "oh-my-ai");
  fs.mkdirSync(dir, { recursive: true });
  if (content) fs.writeFileSync(path.join(dir, "config.json"), content);
  return path.dirname(dir);
}
const CFG = {
  unset: configDir("unset", null),
  dev: configDir("dev", '{"update":{"channel":"dev"}}'),
  prod: configDir("prod", '{"update":{"channel":"prod"}}'),
  broken: configDir("broken", "{"),
};

const docsRoot = path.join(base, "docs");
const repoConfig = path.join(base, "repos.json");
fs.mkdirSync(docsRoot);
const registered = [];

function commit(work, files, message, manifest = true) {
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(work, rel)), { recursive: true });
    fs.writeFileSync(path.join(work, rel), content);
  }
  if (manifest) {
    const g = spawnSync(process.execPath, [CLI, "knowledge", "manifest", work, "--apply"], { encoding: "utf8" });
    assert.equal(g.status, 0, g.stderr);
  }
  // -f: .gitignore 대상이 커밋된 저장소도 만든다.
  git(work, ["add", "-A", "-f"]);
  git(work, ["commit", "-q", "-m", message]);
}
// main 과 (있으면) dev 를 가진 원격과 클론.
function makeRepo(id, mainFiles, devFiles) {
  const work = path.join(base, `work-${id}`);
  const bare = path.join(base, `${id}.git`);
  fs.mkdirSync(work);
  git(work, ["init", "-q", "-b", "main"]);
  commit(work, mainFiles, "main");
  git(base, ["init", "-q", "--bare", "-b", "main", bare]);
  git(work, ["remote", "add", "origin", bare]);
  git(work, ["push", "-q", "origin", "main"]);
  if (devFiles) {
    git(work, ["checkout", "-q", "-b", "dev"]);
    commit(work, devFiles, "dev");
    git(work, ["push", "-q", "origin", "dev"]);
  }
  git(base, ["clone", "-q", bare, path.join(docsRoot, id)]);
  registered.push({ id, remote: bare, branch: "main" });
  fs.writeFileSync(repoConfig, JSON.stringify({ repos: registered }));
  return { work, bare, clone: path.join(docsRoot, id) };
}

function run(args, { cfg = CFG.dev, root = harness, env = {} } = {}) {
  const code = `import { runFacade } from ${JSON.stringify(FACADE)};
process.exitCode = runFacade("knowledge", ${JSON.stringify(args)}, { repoRoot: ${JSON.stringify(root)}, env: process.env });`;
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", code], {
    encoding: "utf8",
    env: { ...process.env, XDG_CONFIG_HOME: cfg, OHMYAI_KNOWLEDGE_REPO_CONFIG: repoConfig, OHMYAI_DOCS_ROOT: docsRoot, ...env },
  });
  return { code: r.status, out: r.stdout, err: r.stderr };
}
const json = r => JSON.parse(r.out);
const withoutReview = r => {
  const { in_review: _omit, ...rest } = json(r);
  return rest;
};
const reasons = d => Object.fromEntries(d.in_review.documents.map(x => [x.id, x.reason]));

const A = makeRepo("docs-a", {
  "adr/ADR-0001-body.md": doc("ADR-0001", "accepted", "알파 본문만 바뀜", "main 본문"),
  "adr/ADR-0002-same.md": doc("ADR-0002", "accepted", "알파 그대로"),
  "adr/ADR-0003-mark.md": doc("ADR-0003", "accepted", "알파 대체 표시"),
  "adr/ADR-0004-target.md": doc("ADR-0004", "accepted", "베타 새로 대체됨"),
}, {
  "adr/ADR-0001-body.md": doc("ADR-0001", "accepted", "알파 본문만 바뀜", "dev 본문"),
  "adr/ADR-0003-mark.md": doc("ADR-0003", "superseded", "알파 대체 표시"),
  "adr/ADR-0005-new.md": doc("ADR-0005", "accepted", "알파 dev 에만 있음", "dev 전용 본문", ['supersedes: "[[ADR-0004]]"']),
});
const only = ["--repos", "docs-a", "--topic", "알파"];
const J = ["--format", "json"];
const T = ["--format", "text"];

test("dev 의 accepted·본문 변경·대체 표시는 main 결과를 바꾸지 않고 검토 중으로만 나온다", () => {
  const off = run(["resolve", ...only, ...J], { cfg: CFG.unset });
  const on = run(["resolve", ...only, ...J]);
  assert.equal(on.code, 0, on.err);
  assert.deepEqual([on.code, on.err], [off.code, off.err]);
  assert.deepEqual(withoutReview(on), json(off));
  assert.deepEqual(json(on).results.map(r => [r.id, r.eligibility]), [["ADR-0001", "effective"], ["ADR-0002", "effective"], ["ADR-0003", "effective"]]);
  assert.equal(json(on).in_review.count, 3);
  assert.equal("documents" in json(on).in_review, false);
});

test("--include-draft: 사유와 함께 목록을 내고 dev 의 상태값은 싣지 않는다", () => {
  const off = run(["resolve", ...only, "--include-draft", ...J], { cfg: CFG.unset });
  const on = run(["resolve", ...only, "--include-draft", ...J]);
  assert.deepEqual(withoutReview(on), json(off));
  assert.deepEqual(reasons(json(on)), { "ADR-0001": "dev_changed", "ADR-0003": "dev_changed", "ADR-0005": "dev_only" });
  assert.ok(json(on).in_review.documents.every(d => !("status" in d) && !("eligibility" in d) && d.verified === true));
});

test("text: 기본은 한 줄, 목록은 --include-draft 일 때만. 앞부분은 기존 출력과 같다", () => {
  const off = run(["resolve", ...only, ...T], { cfg: CFG.unset });
  const on = run(["resolve", ...only, ...T]);
  assert.ok(on.out.startsWith(off.out));
  assert.match(on.out.slice(off.out.length), /^검토 중 3개 — [^\n]*--include-draft\n$/);
  assert.doesNotMatch(on.out, /ADR-0005/);
  assert.match(run(["resolve", ...only, "--include-draft", ...T]).out, /docs-a ADR-0005 — dev에만 있음/);
});

test("주제·유형과 맞는 문서만 세고, dev 문서가 새로 대체한 문서는 원문이 같아도 알린다", () => {
  const beta = json(run(["resolve", "--repos", "docs-a", "--topic", "베타", "--include-draft", ...J]));
  assert.deepEqual(reasons(beta), { "ADR-0004": "dev_changed" });
  assert.equal(beta.results.find(r => r.id === "ADR-0004").eligibility, "effective");
  assert.equal(json(run(["resolve", ...only, "--types", "spec", ...J])).in_review.count, 0);
});

test("미설정·prod·깨진 설정·기준 확인 못 함이면 json·text·show 출력이 바이트까지 같다", () => {
  for (const args of [["resolve", ...only, ...J], ["resolve", ...only, "--include-draft", ...T], ["show", "ADR-0001", "--repos", "docs-a", ...J], ["show", "ADR-0005", "--repos", "docs-a", ...T]]) {
    const plain = run(args, { cfg: CFG.unset });
    assert.doesNotMatch(plain.out, /검토 중|in_review/);
    for (const o of [{ cfg: CFG.prod }, { cfg: CFG.broken }, { cfg: CFG.dev, root: harnessNoDev }]) assert.deepEqual(run(args, o), plain);
  }
});

test("show: main 본문이 기본이고 dev 변경은 본문 앞 머리에서만 알린다", () => {
  const r = json(run(["show", "ADR-0001", "--repos", "docs-a", ...J]));
  assert.match(r.body, /main 본문/);
  assert.equal(r.eligibility, "effective");
  assert.deepEqual(reasons(r), { "ADR-0001": "dev_changed" });
  const t = run(["show", "ADR-0001", "--repos", "docs-a", ...T]);
  assert.equal(t.code, 0);
  assert.ok(t.out.indexOf("검토 중(승인 전)") > 0 && t.out.indexOf("검토 중(승인 전)") < t.out.indexOf("---- 문서 내용("));
  assert.doesNotMatch(t.out, /dev 본문\n/);
  assert.doesNotMatch(run(["show", "ADR-0002", "--repos", "docs-a", ...T]).out, /검토 중/);
});

test("show: dev 에만 있는 문서는 본문 없이 검토 중이라고만 알린다(종료 1)", () => {
  const r = run(["show", "ADR-0005", "--repos", "docs-a", ...J]);
  assert.equal(r.code, 1);
  assert.equal(json(r).body, null);
  assert.equal(json(r).eligibility, null);
  assert.deepEqual(reasons(json(r)), { "ADR-0005": "dev_only" });
  const t = run(["show", "ADR-0005", "--repos", "docs-a", ...T]);
  assert.match(t.out, /검토 중\(승인 전\): docs-a ADR-0005 — dev에만 있음/);
  assert.doesNotMatch(t.out, /dev 전용 본문/);
});

test("offline: 받지 않고 로컬 origin/dev 만 보며 미확인으로 표시한다", () => {
  const before = git(A.clone, ["rev-parse", "origin/dev"]);
  commit(A.work, { "adr/ADR-0006-later.md": doc("ADR-0006", "accepted", "알파 나중 문서") }, "dev 2");
  git(A.work, ["push", "-q", "origin", "dev"]);
  const r = json(run(["resolve", ...only, "--offline", "--include-draft", ...J]));
  assert.equal(git(A.clone, ["rev-parse", "origin/dev"]), before);
  assert.deepEqual([r.in_review.count, r.in_review.repos["docs-a"].state, r.in_review.repos["docs-a"].fetched], [3, "offline", false]);
  assert.ok(r.in_review.documents.every(d => d.verified === false));
  assert.match(run(["resolve", ...only, "--offline", ...T]).out, /검토 중 3개 \(미확인/);
  // 온라인이면 새 문서까지 받는다.
  assert.equal(json(run(["resolve", ...only, ...J])).in_review.count, 4);
});

test("추가 fetch 는 저장소별 1회이고 main fetch 는 그대로다", () => {
  const trace = path.join(base, "trace");
  run(["resolve", ...only, ...J], { env: { GIT_TRACE: trace } });
  const fetches = fs.readFileSync(trace, "utf8").split("\n").filter(l => / built-in: git fetch origin /.test(l));
  assert.equal(fetches.length, 2, fetches.join("\n"));
  assert.match(fetches[0], /fetch origin main$/);
});

const N = makeRepo("docs-n", { "adr/ADR-0101-n.md": doc("ADR-0101", "accepted", "알파 dev 없는 저장소") }, null);
test("dev 를 못 읽으면 main 결과·종료 코드는 그대로이고 0개가 아니라 확인 못 함으로 알린다", () => {
  const args = ["resolve", "--repos", "docs-n", "--topic", "알파"];
  const off = run([...args, ...J], { cfg: CFG.unset });
  const on = run([...args, ...J]);
  assert.deepEqual([on.code, on.err, withoutReview(on)], [off.code, off.err, json(off)]);
  assert.equal(json(on).results[0].eligibility, "effective");
  assert.deepEqual([json(on).in_review.repos["docs-n"].state, json(on).in_review.repos["docs-n"].count], ["unknown", null]);
  const t = run([...args, ...T]).out;
  assert.match(t, /검토 중 문서 확인 못 함: docs-n/);
  assert.doesNotMatch(t, /검토 중 0개/);
  assert.match(run([...args, "--offline", ...T]).out, /확인 못 함: docs-n — 로컬에 origin\/dev 없음/);
  // 일부 저장소만 확인했으면 그렇게 밝힌다.
  assert.match(run(["resolve", "--repos", "docs-a,docs-n", "--topic", "알파", ...T]).out, /검토 중 4개 \(확인한 저장소만\)/);
});

test("클론이 없거나 원격 주소가 다르면 dev 를 읽지 않고 기존 결과를 유지한다", () => {
  git(N.clone, ["remote", "set-url", "origin", A.bare]);
  const args = ["resolve", "--repos", "docs-n", ...J];
  const on = run(args);
  assert.deepEqual(withoutReview(on), json(run(args, { cfg: CFG.unset })));
  assert.equal(json(on).in_review.repos["docs-n"].state, "unknown");
  assert.notEqual(spawnSync("git", ["-C", N.clone, "rev-parse", "--verify", "-q", "origin/dev"]).status, 0);
});

test("최상위 값: 하나도 확인 못 했으면 0·빈 목록이 아니라 null, 일부만 확인했으면 complete 가 false 다", () => {
  const top = args => {
    const { count, complete, documents } = json(run([...args, ...J])).in_review;
    return { count, complete, documents: documents && documents.map(d => d.id) };
  };
  const none = { count: null, complete: false, documents: null };
  assert.deepEqual(top(["resolve", "--repos", "docs-n", "--include-draft"]), none);
  assert.deepEqual(top(["show", "ADR-0101", "--repos", "docs-n"]), none);
  assert.deepEqual(top(["resolve", "--repos", "docs-n"]), { ...none, documents: undefined });
  assert.deepEqual(top(["show", "ADR-0005", "--repos", "docs-a,docs-n"]), { count: 1, complete: false, documents: ["ADR-0005"] });
  assert.deepEqual(top(["resolve", "--repos", "docs-a,docs-n", "--topic", "베타", "--include-draft"]), { count: 1, complete: false, documents: ["ADR-0004"] });
  assert.deepEqual(top(["show", "ADR-0002", "--repos", "docs-a"]), { count: 0, complete: true, documents: [] });
  assert.deepEqual(top(["resolve", "--repos", "docs-a", "--topic", "베타", "--include-draft"]), { count: 1, complete: true, documents: ["ADR-0004"] });
});

const M = makeRepo("docs-m", {
  "adr/ADR-0201-m.md": doc("ADR-0201", "accepted", "알파 main 이 먼저 고침"),
  "adr/ADR-0202-m.md": doc("ADR-0202", "accepted", "알파 dev 가 고침"),
}, { "adr/ADR-0202-m.md": doc("ADR-0202", "draft", "알파 dev 가 고침") });
test("main 만 앞서 바뀐 문서는 세지 않는다", () => {
  git(M.work, ["checkout", "-q", "main"]);
  commit(M.work, { "adr/ADR-0201-m.md": doc("ADR-0201", "accepted", "알파 main 이 먼저 고침", "main 새 본문") }, "main 2");
  git(M.work, ["push", "-q", "origin", "main"]);
  assert.deepEqual(reasons(json(run(["resolve", "--repos", "docs-m", "--topic", "알파", "--include-draft", ...J]))), { "ADR-0202": "dev_changed" });
});

test("dev 의 목록 파일이 낡아도 알리고, 구조 오류면 확인 못 함으로 둔다", () => {
  git(M.work, ["checkout", "-q", "dev"]);
  commit(M.work, { "adr/ADR-0203-m.md": doc("ADR-0203", "accepted", "알파 목록 갱신 안 함") }, "dev drift", false);
  git(M.work, ["push", "-q", "origin", "dev"]);
  const args = ["resolve", "--repos", "docs-m", "--topic", "알파", "--include-draft", ...J];
  assert.equal(reasons(json(run(args)))["ADR-0203"], "dev_only");
  commit(M.work, { "adr/ADR-0204-m.md": doc("ADR-0203", "accepted", "알파 id 중복") }, "dev dup", false);
  git(M.work, ["push", "-q", "origin", "dev"]);
  const r = json(run(args));
  assert.equal(r.in_review.repos["docs-m"].state, "unknown");
  assert.match(r.in_review.repos["docs-m"].reason, /구조 오류/);
  assert.equal(r.results.length, 2);
});

const G = makeRepo("docs-g", {
  ".gitignore": "private/\n",
  "adr/ADR-0301-g.md": doc("ADR-0301", "accepted", "감마 공개"),
  "private/ADR-0302-g.md": doc("ADR-0302", "accepted", "감마 무시됨"),
}, {
  "adr/ADR-0301-g.md": doc("ADR-0301", "accepted", "감마 공개", "dev 본문"),
  "private/ADR-0302-g.md": doc("ADR-0302", "accepted", "감마 무시됨", "dev 본문"),
  "private/ADR-0303-g.md": doc("ADR-0303", "accepted", "감마 dev 무시됨"),
});
test("상속된 git 환경에서도 무시 문서는 검토 중에 나오지 않는다", () => {
  const linked = path.join(base, "linked-g");
  git(G.clone, ["worktree", "add", "-q", "--detach", linked, "origin/dev"]);
  const dir = git(linked, ["rev-parse", "--absolute-git-dir"]);
  const env = { GIT_DIR: dir, GIT_INDEX_FILE: path.join(dir, "index") };
  const args = ["resolve", "--repos", "docs-g", "--topic", "감마", "--include-draft"];
  const r = run([...args, ...J], { env });
  assert.deepEqual(reasons(json(r)), { "ADR-0301": "dev_changed" }, r.err);
  assert.doesNotMatch(r.out + r.err, /무시됨|private\//);
  assert.deepEqual(json(r), json(run([...args, ...J])));
  for (const id of ["ADR-0301", "ADR-0302", "ADR-0303"]) {
    const show = ["show", id, "--repos", "docs-g", ...T];
    const inherited = run(show, { env });
    const plain = run(show);
    assert.deepEqual([inherited.code, inherited.out, inherited.err], [plain.code, plain.out, plain.err]);
    assert.doesNotMatch(inherited.out + inherited.err, /무시됨|private\//);
    if (id === "ADR-0301") assert.match(inherited.out, /검토 중/);
    else assert.doesNotMatch(inherited.out + inherited.err, /검토 중/);
  }
});

test("무시 확인이 안 되면 검토 중 목록은 0개가 아니라 확인 못 함이고 무시 문서를 내지 않는다", () => {
  const real = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
  const shim = (name, when) => {
    const bin = path.join(base, `bin-${name}`);
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, "git"), `#!/bin/sh\nif [ "$3" = check-ignore ]${when}; then exit 128; fi\nexec '${real}' "$@"\n`, { mode: 0o755 });
    return { PATH: `${bin}${path.delimiter}${process.env.PATH}` };
  };
  const args = ["resolve", "--repos", "docs-g", "--topic", "감마", "--include-draft"];
  // dev 에만 있는 파일로 dev 임시 트리에서만 실패시킨다. main 결과는 그대로여야 한다.
  const env = shim("dev", ' && [ -e "$2/private/ADR-0303-g.md" ]');
  const r = run([...args, ...J], { env });
  assert.equal(json(r).in_review.repos["docs-g"].state, "unknown", r.out);
  assert.match(json(r).in_review.repos["docs-g"].reason, /무시 여부를 확인하지 못했다/);
  assert.equal(json(r).in_review.documents, null);
  assert.deepEqual(json(r).results, json(run([...args, ...J])).results);
  for (const x of [r, run([...args, ...T], { env }), run(["show", "ADR-0303", "--repos", "docs-g", ...T], { env }), run([...args, ...T], { env: shim("all", "") })]) {
    assert.doesNotMatch(x.out + x.err, /무시됨|private\/|검토 중\(승인 전\)/);
    if (x !== r) assert.match(x.out + x.err, /검토 중 문서 확인 못 함/);
  }
});

test("git 실행이 중단되면 공통 조상 없음·dev 없음으로 읽지 않고 확인 못 함으로 둔다", () => {
  const real = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
  const args = ["resolve", "--repos", "docs-g", "--topic", "감마", "--include-draft"];
  const main = json(run([...args, ...J])).results;
  // $2 는 -C 로 받은 폴더, $3 부터 하위 명령이다.
  const steps = {
    "merge-base": '[ "$3" = merge-base ]',
    "dev-ref": '[ "$3" = rev-parse ] && [ "$6" = "refs/remotes/origin/dev^{commit}" ]',
    "ls-tree": '[ "$3" = ls-tree ]',
  };
  for (const [name, when] of Object.entries(steps)) {
    const bin = path.join(base, `bin-killed-${name}`);
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, "git"), `#!/bin/sh\nif [ "\${2##*/}" = docs-g ] && ${when}; then kill -9 $$; fi\nexec '${real}' "$@"\n`, { mode: 0o755 });
    const d = json(run([...args, ...J], { env: { PATH: `${bin}${path.delimiter}${process.env.PATH}` } }));
    assert.equal(d.in_review.repos["docs-g"].state, "unknown", name);
    assert.match(d.in_review.repos["docs-g"].reason, /신호로 중단됨 \(SIGKILL\)/, name);
    assert.equal(d.in_review.documents, null, name);
    assert.deepEqual(d.results, main, name);
  }
});

test("고정 커밋 스냅숏은 격리된 원천으로만 읽는다", () => {
  for (const f of ["knowledge-resolve.mjs", "knowledge-in-review.mjs"]) {
    const text = fs.readFileSync(path.join(repoRoot, "scripts", "lib", f), "utf8");
    assert.match(text, /createSnapshotSource\(tmp/, f);
    assert.doesNotMatch(text, /createLocalSource/, f);
  }
});

fs.rmSync(base, { recursive: true, force: true });
if (failed) {
  console.log(`${failed} FAILED`);
  process.exit(1);
}
console.log("knowledge in-review: OK");
