#!/usr/bin/env node
// RPL-319 knowledge resolve 테스트 (ADR-0009): 선택 규칙 1~11, drift·manifest 없음·클론 없음·fetch 실패,
// topic 매칭, include-draft, no-partial, --repos 목록 밖 id(exit 2), 임시 디렉터리 정리.
// 모든 대상은 임시 디렉터리다. 실제 docs 레포는 건드리지 않는다.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { judge } from "./lib/knowledge-resolve.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLI = path.join(repoRoot, "scripts", "oh-my-ai.mjs");
const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "knowledge-resolve-test-")));
const tmpDir = path.join(base, "tmp"); // 자식 프로세스의 TMPDIR: 정리 검사용 전용 디렉터리
fs.mkdirSync(tmpDir);
let failed = 0;
let seq = 0;
const GIT = ["-c", "user.name=test", "-c", "user.email=test@example.com"];

function git(cwd, args) {
  const r = spawnSync("git", [...GIT, "-C", cwd, ...args], { encoding: "utf8" });
  assert.equal(r.status, 0, `git ${args.join(" ")} failed: ${r.stderr}`);
  return r.stdout.trim();
}

function cli(args, { env = {} } = {}) {
  const r = spawnSync(process.execPath, [CLI, "knowledge", ...args], {
    encoding: "utf8",
    env: { ...process.env, TMPDIR: tmpDir, OHMYAI_DOCS_ROOT: "", ...env },
  });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

function resolveJson(args) {
  const r = cli(["resolve", "--offline", "--format", "json", ...args]);
  assert.equal(r.code, 0, `resolve exit ${r.code}: ${r.err}`);
  return JSON.parse(r.out);
}

// 머리말 문서 한 개. fields 값이 배열이면 인라인 목록으로 쓴다.
function doc(fields, title) {
  const lines = ["---"];
  for (const [k, v] of Object.entries(fields)) lines.push(Array.isArray(v) ? `${k}: [${v.join(", ")}]` : `${k}: ${v}`);
  lines.push("---", `# ${title}`, "", "본문");
  return lines.join("\n") + "\n";
}

// docs 레포 한 개를 만든다: 작업 트리 → manifest 생성(실제 generator) → bare 원격 → 임시 루트의 클론.
// opts.manifest=false 면 manifest 를 만들지 않는다. 반환: { work, bare, clone }.
function makeRepo(root, id, files, { manifest = true } = {}) {
  seq += 1;
  const work = path.join(base, `work-${seq}-${id}`);
  const bare = path.join(base, `remote-${seq}-${id}.git`);
  fs.mkdirSync(work, { recursive: true });
  git(work, ["init", "-q", "-b", "main"]);
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(work, rel)), { recursive: true });
    fs.writeFileSync(path.join(work, rel), content);
  }
  if (manifest) {
    const g = spawnSync(process.execPath, [CLI, "knowledge", "manifest", work, "--apply"], { encoding: "utf8" });
    assert.equal(g.status, 0, `generator failed: ${g.stderr}`);
  }
  git(work, ["add", "-A"]);
  git(work, ["commit", "-q", "-m", "fixture"]);
  spawnSync("git", ["init", "-q", "--bare", "-b", "main", bare]);
  git(work, ["remote", "add", "origin", bare]);
  git(work, ["push", "-q", "origin", "main"]);
  fs.mkdirSync(root, { recursive: true });
  const clone = path.join(root, id);
  spawnSync("git", ["clone", "-q", bare, clone]);
  return { work, bare, clone };
}

function commitAndPush(work, message) {
  git(work, ["add", "-A"]);
  git(work, ["commit", "-q", "-m", message]);
  git(work, ["push", "-q", "origin", "main"]);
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

const ID = "shared-ai-architecture";

// 규칙 1~11을 한 레포에 모두 심는다. 각 문서 옆 주석이 기대 판정이다.
const RULES_FILES = {
  "docs/adr/ADR-R2-deprecated.md": doc({ id: "ADR-R2", status: "deprecated" }, "Rule2 Deprecated"), // 2 제외
  "docs/adr/ADR-R3-superseded.md": doc({ id: "ADR-R3", status: "superseded" }, "Rule3 Superseded"), // 3 제외
  "docs/adr/ADR-R4-unmapped.md": doc({ id: "ADR-R4" }, "Rule4 Unmapped"), // 4 uncertain (status null)
  "docs/adr/ADR-R5-draft.md": doc({ id: "ADR-R5", status: "in_review" }, "Rule5 Draft"), // 5 draft (status_raw in_review)
  "docs/adr/ADR-R6-effective.md": doc({ id: "ADR-R6", status: "accepted" }, "Gamma Retrieval Policy"), // 6 effective
  "docs/adr/ADR-R7a-multi.md": doc({ id: "ADR-R7a", status: "accepted" }, "Rule7 Old Multi"), // 7 uncertain (대체자 2건)
  "docs/adr/ADR-R7b-next.md": doc({ id: "ADR-R7b", status: "accepted", supersedes: ["ADR-R7a"] }, "Rule7 Next B"),
  "docs/adr/ADR-R7c-next.md": doc({ id: "ADR-R7c", status: "accepted", supersedes: ["ADR-R7a"] }, "Rule7 Next C"),
  "docs/adr/ADR-R8a-unscoped.md": doc({ id: "ADR-R8a", status: "accepted" }, "Rule8 Unscoped Old"), // 8 제외 superseded_unscoped
  "docs/adr/ADR-R8b-next.md": doc({ id: "ADR-R8b", status: "accepted", supersedes: ["ADR-R8a"] }, "Rule8 Next"),
  "docs/adr/ADR-R9a-full.md": doc({ id: "ADR-R9a", status: "accepted", superseded_scope: "전체 대체", remaining_valid_scope: [] }, "Rule9 Full Old"), // 9 제외
  "docs/adr/ADR-R9b-next.md": doc({ id: "ADR-R9b", status: "accepted", supersedes: ["ADR-R9a"] }, "Rule9 Next"),
  "docs/adr/ADR-R10a-conflict.md": doc({ id: "ADR-R10a", status: "accepted", remaining_valid_scope: [] }, "Rule10 Conflict Old"), // 10 uncertain
  "docs/adr/ADR-R10b-next.md": doc({ id: "ADR-R10b", status: "accepted", supersedes: ["ADR-R10a (partial: 일부만)"] }, "Rule10 Next"),
  "docs/adr/ADR-R11a-partial.md": doc({ id: "ADR-R11a", status: "accepted", superseded_scope: "옛 범위", remaining_valid_scope: ["남은 범위 하나", "남은 범위 둘"] }, "Rule11 Partial Old"), // 11 partial
  "docs/adr/ADR-R11b-next.md": doc({ id: "ADR-R11b", status: "accepted", supersedes: ["ADR-R11a"] }, "Rule11 Next"),
};

let rulesRoot;
let rulesOut;
test("규칙 1~11 전체: 판정 결과와 제외 사유가 기대와 일치하고 임시 디렉터리를 남기지 않는다", () => {
  rulesRoot = path.join(base, "root-rules");
  makeRepo(rulesRoot, ID, RULES_FILES);
  rulesOut = resolveJson(["--root", rulesRoot, "--repos", ID]);
  const eff = Object.fromEntries(rulesOut.results.map(r => [r.id, r.eligibility]));
  assert.equal(eff["ADR-R6"], "effective");
  assert.equal(eff["ADR-R7b"], "effective");
  assert.equal(eff["ADR-R7c"], "effective");
  assert.equal(eff["ADR-R8b"], "effective");
  assert.equal(eff["ADR-R11b"], "effective");
  assert.equal(eff["ADR-R4"], "uncertain");
  assert.equal(eff["ADR-R7a"], "uncertain");
  assert.equal(eff["ADR-R10a"], "uncertain");
  assert.equal(eff["ADR-R11a"], "partial");
  const r11 = rulesOut.results.find(r => r.id === "ADR-R11a");
  assert.deepEqual(r11.effective_scope, ["남은 범위 하나", "남은 범위 둘"]);
  const reason = Object.fromEntries(rulesOut.excluded.map(e => [e.id, e.reason]));
  assert.equal(reason["ADR-R2"], "deprecated");
  assert.equal(reason["ADR-R3"], "superseded_status");
  assert.equal(reason["ADR-R5"], "draft_hidden");
  assert.equal(reason["ADR-R8a"], "superseded_unscoped");
  assert.equal(reason["ADR-R9a"], "superseded_full");
  assert.equal(rulesOut.results.find(r => r.id === "ADR-R7a").reason, "multiple_superseders");
  assert.equal(rulesOut.results.find(r => r.id === "ADR-R4").reason, "unmapped_status");
  assert.equal(rulesOut.results.find(r => r.id === "ADR-R10a").reason, "scope_field_conflict");
  assert.equal(rulesOut.coverage[ID].state, "ok");
  assert.match(rulesOut.note, /결과 없음 ≠ 문서 없음/);
  assert.equal(fs.readdirSync(tmpDir).length, 0, "임시 트리 정리 실패");
});

test("규칙 1(순환): 순환에 든 문서는 uncertain(cycle)으로 판정한다 (generator 가 순환을 막아 단위로 검증)", () => {
  const byId = new Map([
    ["ADR-C1", { id: "ADR-C1", supersedes: ["ADR-C2"], superseded_by: ["ADR-C2"] }],
    ["ADR-C2", { id: "ADR-C2", supersedes: ["ADR-C1"], superseded_by: ["ADR-C1"] }],
  ]);
  const j = judge({ ...byId.get("ADR-C1"), status: "accepted", superseded_by: ["ADR-C2"] }, byId, new Set(["ADR-C1"]));
  assert.equal(j.eligibility, "uncertain");
  assert.equal(j.reason, "cycle");
});

test("topic: 제목·범위 항목에 맞는 문서만 matched 와 함께 남고, 안 맞는 문서는 results·excluded 어디에도 없다", () => {
  const byTitle = resolveJson(["--root", rulesRoot, "--repos", ID, "--topic", "gamma"]);
  assert.deepEqual(byTitle.results.map(r => r.id), ["ADR-R6"]);
  assert.deepEqual(byTitle.results[0].matched, ["gamma"]);
  assert.equal(byTitle.excluded.length, 0, "매칭 안 된 문서가 excluded 에 들어갔다");
  const byScope = resolveJson(["--root", rulesRoot, "--repos", ID, "--topic", "남은 범위 둘"]);
  const partial = byScope.results.find(r => r.id === "ADR-R11a");
  assert.ok(partial, "범위 항목 매칭 실패");
  assert.ok(partial.matched.includes("둘"));
  assert.ok(!byScope.results.some(r => r.id === "ADR-R6"));
});

test("--include-draft: draft 를 eligibility draft 로 보이고 status_raw 를 보존한다", () => {
  const r = resolveJson(["--root", rulesRoot, "--repos", ID, "--include-draft", "--topic", "draft"]);
  const d = r.results.find(x => x.id === "ADR-R5");
  assert.ok(d, "draft 문서가 결과에 없다");
  assert.equal(d.eligibility, "draft");
  assert.equal(d.status_raw, "in_review");
  assert.equal(r.query.include.draft, true);
});

test("--no-partial: partial 문서는 결과에서 빠지고 excluded(partial_hidden)에 남는다", () => {
  const r = resolveJson(["--root", rulesRoot, "--repos", ID, "--no-partial"]);
  assert.ok(!r.results.some(x => x.eligibility === "partial"));
  const e = r.excluded.find(x => x.id === "ADR-R11a");
  assert.equal(e.reason, "partial_hidden");
});

test("drift: 커밋된 manifest 와 원본이 다르면 레포를 제외하고 drift 경고를 남긴다", () => {
  const root = path.join(base, "root-drift");
  const repo = makeRepo(root, "carelog-architecture", { "adr/ADR-D1.md": doc({ id: "ADR-D1", status: "accepted" }, "Drift One") });
  fs.writeFileSync(path.join(repo.work, "adr/ADR-D1.md"), doc({ id: "ADR-D1", status: "superseded" }, "Drift One")); // manifest 가 기록하는 status 를 바꿔야 drift 가 난다
  commitAndPush(repo.work, "change without manifest");
  git(repo.clone, ["fetch", "-q", "origin", "main"]);
  const r = resolveJson(["--root", root, "--repos", "carelog-architecture"]);
  assert.equal(r.coverage["carelog-architecture"].state, "drift");
  assert.equal(r.results.length, 0);
  assert.ok(r.warnings.some(w => w.code === "drift" && w.repo === "carelog-architecture"));
});

test("manifest 없음: 파일명 스캔으로 대신하지 않고 manifest_missing 으로 제외한다", () => {
  const root = path.join(base, "root-nomanifest");
  makeRepo(root, "finance-harness-architecture", { "adr/ADR-001-x.md": doc({ status: "accepted" }, "No Manifest") }, { manifest: false });
  const r = resolveJson(["--root", root, "--repos", "finance-harness-architecture"]);
  assert.equal(r.coverage["finance-harness-architecture"].state, "manifest_missing");
  assert.equal(r.results.length, 0);
});

test("클론 없음: unreachable 로 표시하고 레포를 제외한다 (exit 0)", () => {
  const root = path.join(base, "root-empty");
  fs.mkdirSync(root, { recursive: true });
  const r = cli(["resolve", "--offline", "--format", "json", "--root", root, "--repos", "harness-foundation-docs"]);
  assert.equal(r.code, 0);
  const j = JSON.parse(r.out);
  assert.equal(j.coverage["harness-foundation-docs"].state, "unreachable");
  assert.equal(j.results.length, 0);
});

test("fetch 실패: stale_clone 으로 표시하고 로컬 origin 결과를 포함하되 경고를 남긴다", () => {
  const root = path.join(base, "root-stale");
  const repo = makeRepo(root, ID, { "docs/adr/ADR-S1.md": doc({ id: "ADR-S1", status: "accepted" }, "Stale One") });
  git(repo.clone, ["remote", "set-url", "origin", path.join(base, "no-such-remote.git")]);
  const r = cli(["resolve", "--format", "json", "--root", root, "--repos", ID]);
  assert.equal(r.code, 0);
  const j = JSON.parse(r.out);
  assert.equal(j.coverage[ID].state, "stale_clone");
  assert.ok(j.results.some(x => x.id === "ADR-S1"));
  assert.ok(j.warnings.some(w => w.code === "stale_clone"));
});

test("fetch 성공: origin 의 새 커밋을 기준으로 삼고 manifest_sha 를 그 커밋으로 표시한다", () => {
  const root = path.join(base, "root-fetch");
  const repo = makeRepo(root, ID, { "docs/adr/ADR-F1.md": doc({ id: "ADR-F1", status: "accepted" }, "Fetch One") });
  fs.writeFileSync(path.join(repo.work, "docs/adr/ADR-F2.md"), doc({ id: "ADR-F2", status: "accepted" }, "Fetch Two"));
  const gen = spawnSync(process.execPath, [CLI, "knowledge", "manifest", repo.work, "--apply"], { encoding: "utf8" });
  assert.equal(gen.status, 0);
  commitAndPush(repo.work, "add second doc");
  const head = git(repo.work, ["rev-parse", "HEAD"]);
  const r = cli(["resolve", "--format", "json", "--root", root, "--repos", ID]);
  const j = JSON.parse(r.out);
  assert.equal(j.coverage[ID].state, "ok");
  assert.equal(j.coverage[ID].fetched, true);
  assert.equal(j.coverage[ID].manifest_sha, head);
  assert.ok(j.results.some(x => x.id === "ADR-F2"));
});

test("구조 오류(중복 id): structure_error 로 레포를 제외한다", () => {
  const root = path.join(base, "root-dup");
  const repo = makeRepo(root, ID, { "docs/adr/ADR-P1.md": doc({ id: "ADR-P1", status: "accepted" }, "Dup One") });
  fs.writeFileSync(path.join(repo.work, "docs/adr/ADR-P2.md"), doc({ id: "ADR-P1", status: "accepted" }, "Dup Two"));
  commitAndPush(repo.work, "duplicate id");
  git(repo.clone, ["fetch", "-q", "origin", "main"]);
  const r = resolveJson(["--root", root, "--repos", ID]);
  assert.equal(r.coverage[ID].state, "structure_error");
  assert.equal(r.results.length, 0);
});

test("OHMYAI_DOCS_ROOT 환경변수가 --root 없을 때 쓰인다, text 형식은 coverage·note 를 출력한다", () => {
  const r = cli(["resolve", "--offline", "--format", "text", "--repos", ID], { env: { OHMYAI_DOCS_ROOT: rulesRoot } });
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /coverage:/);
  assert.match(r.out, /ADR-R11a/);
  assert.match(r.out, /note: 결과 없음/);
});

test("사용 오류 exit 2: --repos 목록 밖 id, 잘못된 --format, --types 값, 위치 인자", () => {
  assert.equal(cli(["resolve", "--offline", "--repos", "no-such-repo"]).code, 2);
  assert.equal(cli(["resolve", "--offline", "--format", "xml"]).code, 2);
  assert.equal(cli(["resolve", "--offline", "--types", "bogus"]).code, 2);
  assert.equal(cli(["resolve", "--offline", "extra-positional"]).code, 2);
});

fs.rmSync(base, { recursive: true, force: true });
if (failed) {
  console.log(`${failed} test(s) failed`);
  process.exit(1);
}
console.log("all knowledge resolve tests passed");
