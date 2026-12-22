#!/usr/bin/env node
// RPL-608 knowledge show 테스트: 본문을 고정 커밋의 git 객체에서 읽는지, 보이지 않는 문서는 본문 없이 같은 사유로 막히는지 확인한다.
// 임시 bare 원격과 클론만 쓴다(네트워크 없음). 실제 docs 레포를 건드리지 않는다.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLI = path.join(repoRoot, "scripts", "oh-my-ai.mjs");
const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "knowledge-show-test-")));
const GIT = ["-c", "user.name=test", "-c", "user.email=test@example.com"];
let failed = 0;
let seq = 0;

function git(cwd, args) {
  const r = spawnSync("git", [...GIT, "-C", cwd, ...args], { encoding: "utf8" });
  assert.equal(r.status, 0, `git ${args.join(" ")} failed: ${r.stderr}`);
  return r.stdout.trim();
}

// 레포 설정은 테스트 전용 임시 파일로 준다(고정 원격 대신 fixture 경로).
const configFor = root => `${root}.repos.json`;
function writeConfig(root, ids) {
  const repos = ids.map(([id, remote]) => ({ id, remote, branch: "main" }));
  fs.writeFileSync(configFor(root), JSON.stringify({ repos }));
}

function show(root, args) {
  const r = spawnSync(process.execPath, [CLI, "knowledge", "show", ...args, "--root", root], {
    encoding: "utf8",
    env: { ...process.env, OHMYAI_KNOWLEDGE_REPO_CONFIG: configFor(root), OHMYAI_DOCS_ROOT: "" },
  });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

function showJson(root, args) {
  const r = show(root, [...args, "--format", "json", "--offline"]);
  return { code: r.code, doc: r.out ? JSON.parse(r.out) : null, err: r.err };
}

function doc(fields, title, body = "본문") {
  const lines = ["---"];
  for (const [k, v] of Object.entries(fields)) lines.push(`${k}: ${v}`);
  lines.push("---", `# ${title}`, "", body);
  return lines.join("\n") + "\n";
}

// docs 레포 한 개: 작업 트리 → manifest 생성(실제 generator) → bare 원격 → 루트의 클론.
function makeRepo(root, id, files) {
  seq += 1;
  const work = path.join(base, `work-${seq}-${id}`);
  const bare = path.join(base, `remote-${seq}-${id}.git`);
  fs.mkdirSync(work, { recursive: true });
  git(work, ["init", "-q", "-b", "main"]);
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(work, rel)), { recursive: true });
    fs.writeFileSync(path.join(work, rel), content);
  }
  const g = spawnSync(process.execPath, [CLI, "knowledge", "manifest", work, "--apply"], { encoding: "utf8" });
  assert.equal(g.status, 0, `generator failed: ${g.stderr}`);
  git(work, ["add", "-A"]);
  git(work, ["commit", "-q", "-m", "fixture"]);
  spawnSync("git", ["init", "-q", "--bare", "-b", "main", bare]);
  git(work, ["remote", "add", "origin", bare]);
  git(work, ["push", "-q", "origin", "main"]);
  fs.mkdirSync(root, { recursive: true });
  const prev = fs.existsSync(configFor(root)) ? JSON.parse(fs.readFileSync(configFor(root), "utf8")).repos.map(r => [r.id, r.remote]) : [];
  writeConfig(root, [...prev, [id, bare]]);
  spawnSync("git", ["clone", "-q", bare, path.join(root, id)]);
  return { work, clone: path.join(root, id) };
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

const root = path.join(base, "root");
const A = makeRepo(root, "docs-a", {
  "adr/ADR-0001-x.md": doc({ id: "ADR-0001", type: "adr", status: "accepted" }, "ADR-0001 본문 확인"),
  "adr/ADR-0002-old.md": doc({ id: "ADR-0002", type: "adr", status: "superseded", superseded_by: '"[[ADR-0003]]"' }, "ADR-0002 대체됨"),
  "adr/ADR-0003-new.md": doc({ id: "ADR-0003", type: "adr", status: "accepted", supersedes: '"[[ADR-0002]]"' }, "ADR-0003 새 결정"),
  "adr/ADR-0004-draft.md": doc({ id: "ADR-0004", type: "adr", status: "draft" }, "ADR-0004 초안"),
  "adr/ADR-0005-long.md": doc({ id: "ADR-0005", type: "adr", status: "accepted" }, "ADR-0005 긴 문서", "가".repeat(25000)),
  "adr/ADR-0030-dup.md": doc({ id: "ADR-0030", type: "adr", status: "accepted" }, "ADR-0030 A쪽"),
});
const C = makeRepo(root, "docs-c", {
  "adr/ADR-0030-dup.md": doc({ id: "ADR-0030", type: "adr", status: "accepted" }, "ADR-0030 C쪽"),
});
// docs-b: 원격에 목록 없이 문서만 커밋해 drift 를 만든다.
const B = makeRepo(root, "docs-b", {
  "adr/ADR-0010-b.md": doc({ id: "ADR-0010", type: "adr", status: "accepted" }, "ADR-0010 B쪽"),
});
fs.writeFileSync(path.join(B.work, "adr/ADR-0011-extra.md"), doc({ id: "ADR-0011", type: "adr", status: "accepted" }, "ADR-0011 목록 밖"));
git(B.work, ["add", "-A"]);
git(B.work, ["commit", "-q", "-m", "drift"]);
git(B.work, ["push", "-q", "origin", "main"]);

test("effective 문서 본문은 고정 커밋 git 객체에서 읽는다(작업 트리 변경 무시)", () => {
  // 클론 작업 트리를 고쳐도 origin/main 커밋 본문을 낸다.
  fs.writeFileSync(path.join(A.clone, "adr/ADR-0001-x.md"), "작업 트리만 바뀐 내용\n");
  const r = showJson(root, ["ADR-0001", "--repos", "docs-a"]);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.doc.eligibility, "effective");
  assert.equal(r.doc.verified, false);
  assert.match(r.doc.commit, /^[0-9a-f]{40}$/);
  assert.equal(r.doc.path, "adr/ADR-0001-x.md");
  assert.match(r.doc.body, /ADR-0001 본문 확인/);
  assert.doesNotMatch(r.doc.body, /작업 트리만 바뀐/);
  assert.equal(r.doc.truncated, false);
});

test("대체된 문서는 본문 없이 대체자 id와 제외 사유를 알린다(종료 1)", () => {
  const r = showJson(root, ["ADR-0002", "--repos", "docs-a"]);
  assert.equal(r.code, 1);
  assert.equal(r.doc.eligibility, "excluded");
  assert.equal(r.doc.body, null);
  assert.deepEqual(r.doc.superseded_by, ["ADR-0003"]);
  assert.match(r.doc.errors[0], /ADR-0003/);
});

test("초안은 기본에서 숨기고 --include-draft에서만 본문을 낸다", () => {
  const hidden = showJson(root, ["ADR-0004", "--repos", "docs-a"]);
  assert.equal(hidden.code, 1);
  assert.equal(hidden.doc.body, null);
  const shown = showJson(root, ["ADR-0004", "--repos", "docs-a", "--include-draft"]);
  assert.equal(shown.code, 0);
  assert.equal(shown.doc.eligibility, "draft");
  assert.match(shown.doc.body, /초안/);
});

test("긴 본문은 상한에서 자르고 잘렸다고 밝힌다", () => {
  const r = showJson(root, ["ADR-0005", "--repos", "docs-a"]);
  assert.equal(r.code, 0);
  assert.equal(r.doc.truncated, true);
  assert.equal([...r.doc.body].length, 20000);
  assert.ok(r.doc.body_chars > 20000);
});

test("경로 인자는 받지 않는다(종료 2)", () => {
  const r = show(root, ["adr/ADR-0001-x.md", "--offline", "--format", "json"]);
  assert.equal(r.code, 2);
  assert.match(r.err, /경로 인자는 받지 않는다/);
});

test("같은 id가 두 저장소에 있으면 고르지 않고 둘 다 알린다(종료 1)", () => {
  const r = showJson(root, ["ADR-0030"]);
  assert.equal(r.code, 1);
  assert.equal(r.doc.body, null);
  assert.match(r.doc.errors[0], /docs-a, docs-c/);
});

test("목록 drift 저장소의 문서는 결과 없음이 아니라 빠진 저장소로 보고한다(종료 1)", () => {
  // 로컬 bare 원격은 네트워크가 아니므로 fetch 를 허용해 새 커밋(목록 밖 문서)을 받는다.
  const online = show(root, ["ADR-0010", "--repos", "docs-b", "--format", "json"]);
  const r = { code: online.code, doc: JSON.parse(online.out) };
  assert.equal(r.code, 1);
  assert.equal(r.doc.coverage["docs-b"].state, "drift");
  assert.match(r.doc.errors[0], /docs-b: drift/);
});

test("없는 id는 종료 1, 텍스트 출력에 미확인 표시와 본문 구분선을 낸다", () => {
  const missing = showJson(root, ["ADR-9999"]);
  assert.equal(missing.code, 1);
  const text = show(root, ["ADR-0001", "--repos", "docs-a", "--offline", "--format", "text"]);
  assert.equal(text.code, 0, text.err);
  assert.match(text.out, /^knowledge show: ADR-0001/m);
  assert.match(text.out, /전체 커밋: [0-9a-f]{40}/);
  assert.match(text.out, /\(미확인/);
  assert.match(text.out, /---- 본문 ----/);
});

fs.rmSync(base, { recursive: true, force: true });
if (failed) {
  console.log(`${failed} test(s) failed`);
  process.exit(1);
}
console.log("knowledge show tests passed");
