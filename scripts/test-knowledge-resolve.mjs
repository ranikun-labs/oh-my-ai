#!/usr/bin/env node
// RPL-319 knowledge resolve 테스트 (ADR-0009): 선택 규칙 1~11, drift·manifest 없음·클론 없음·fetch 실패,
// topic 매칭, include-draft, no-partial, --repos 목록 밖 id(exit 2), 임시 디렉터리 정리.
// 모든 대상은 임시 디렉터리다. 실제 docs 레포는 건드리지 않는다.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createLocalSource } from "./lib/knowledge-local.mjs";
import { git as runGitCommand, judge, normalizeRemote, processRepo, redactText } from "./lib/knowledge-resolve.mjs";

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

// 레포 설정(config)은 실제 config/knowledge-repos.json 대신 루트마다 만든 임시 파일을 쓴다.
// 고정 원격(https://github.com/...)은 로컬 bare 원격과 달라 remote 검사에서 걸리므로, 테스트 config 의 remote 를 fixture 경로로 준다.
const configFor = root => `${root}.repos.json`;
function writeConfig(root, entries) {
  fs.writeFileSync(configFor(root), JSON.stringify({ repos: entries.map(([id, remote]) => ({ id, remote, branch: "main" })) }));
}
function readConfig(root) {
  return fs.existsSync(configFor(root)) ? JSON.parse(fs.readFileSync(configFor(root), "utf8")).repos.map(r => [r.id, r.remote]) : [];
}

function cli(args, { env = {} } = {}) {
  const ri = args.indexOf("--root");
  const root = ri >= 0 ? args[ri + 1] : (env.OHMYAI_DOCS_ROOT || "");
  const cfg = root ? { OHMYAI_KNOWLEDGE_REPO_CONFIG: configFor(root) } : {};
  const r = spawnSync(process.execPath, [CLI, "knowledge", ...args], {
    encoding: "utf8",
    env: { ...process.env, TMPDIR: tmpDir, OHMYAI_DOCS_ROOT: "", ...cfg, ...env },
  });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

function setOrigin(clone, url) {
  git(clone, ["remote", "set-url", "origin", url]);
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
  writeConfig(root, [...readConfig(root).filter(([x]) => x !== id), [id, bare]]);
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
  // 기존 기대값 변경: 이 테스트는 --offline 이므로 state 는 ok 가 아니라 offline 이다(RPL-339).
  assert.equal(rulesOut.coverage[ID].state, "offline");
  assert.ok(rulesOut.results.length > 0 && rulesOut.results.every(x => x.verified === false), "offline 결과가 verified=false 가 아니다");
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
  writeConfig(root, [["harness-foundation-docs", "https://github.com/ranikun-labs/harness-foundation-docs"]]);
  const r = cli(["resolve", "--offline", "--format", "json", "--root", root, "--repos", "harness-foundation-docs"]);
  assert.equal(r.code, 0);
  const j = JSON.parse(r.out);
  assert.equal(j.coverage["harness-foundation-docs"].state, "unreachable");
  assert.equal(j.results.length, 0);
});

test("fetch 실패: stale_clone 으로 표시하고 로컬 origin 결과를 verified=false 로 포함하며 note 가 이를 설명한다", () => {
  const root = path.join(base, "root-stale");
  const repo = makeRepo(root, ID, { "docs/adr/ADR-S1.md": doc({ id: "ADR-S1", status: "accepted" }, "Stale One") });
  // origin URL 은 그대로 두고 원격 저장소만 치워 fetch 를 실패시킨다(remote 검사는 통과해야 한다).
  fs.renameSync(repo.bare, `${repo.bare}.gone`);
  const r = cli(["resolve", "--format", "json", "--root", root, "--repos", ID]);
  assert.equal(r.code, 0);
  const j = JSON.parse(r.out);
  assert.equal(j.coverage[ID].state, "stale_clone");
  const hit = j.results.find(x => x.id === "ADR-S1");
  assert.ok(hit, "stale 레포 결과가 빠졌다");
  assert.equal(hit.verified, false);
  assert.ok(j.warnings.some(w => w.code === "stale_clone"));
  assert.match(j.note, /offline·stale_clone 레포 결과는 최신 원격과 대조되지 않았다\(verified=false\)/);
  assert.match(j.note, /drift·structure_error·manifest_missing·unreachable·remote_mismatch는 결과에서 빠졌고/);
});

test("offline: coverage.state 는 offline, 결과는 verified=false, warnings 에 offline 코드", () => {
  const root = path.join(base, "root-offline");
  makeRepo(root, ID, { "docs/adr/ADR-O1.md": doc({ id: "ADR-O1", status: "accepted" }, "Offline One") });
  const j = resolveJson(["--root", root, "--repos", ID]);
  assert.equal(j.coverage[ID].state, "offline");
  assert.equal(j.coverage[ID].manifest_sha.length, 40);
  assert.equal(j.results.find(x => x.id === "ADR-O1").verified, false);
  assert.ok(j.warnings.some(w => w.code === "offline" && w.repo === ID));
});

test("fetch 성공 결과만 verified=true 다", () => {
  const root = path.join(base, "root-verified");
  makeRepo(root, ID, { "docs/adr/ADR-V1.md": doc({ id: "ADR-V1", status: "accepted" }, "Verified One") });
  const j = JSON.parse(cli(["resolve", "--format", "json", "--root", root, "--repos", ID]).out);
  assert.equal(j.coverage[ID].state, "ok");
  assert.equal(j.results.find(x => x.id === "ADR-V1").verified, true);
});

test("remote 정규화: https·ssh·scp·.git·/·대소문자·토큰·쿼리 변형은 같은 레포, 다른 host·repo 는 다른 레포", () => {
  const want = normalizeRemote("git@github.com:ranikun-labs/shared-ai-architecture.git");
  for (const v of [
    "https://github.com/ranikun-labs/shared-ai-architecture",
    "https://github.com/Ranikun-Labs/Shared-AI-Architecture.git/",
    "ssh://git@github.com/ranikun-labs/shared-ai-architecture.git",
    "https://x-token:SECRET@github.com/ranikun-labs/shared-ai-architecture.git",
    "https://github.com/ranikun-labs/shared-ai-architecture?token=SECRET",
  ]) assert.equal(normalizeRemote(v), want, v);
  assert.notEqual(normalizeRemote("https://github.com/ranikun-labs/other-repo"), want);
  assert.notEqual(normalizeRemote("https://gitlab.com/ranikun-labs/shared-ai-architecture"), want);
});

test("remote 일치: 변형 origin(https·ssh·.git·토큰)은 config 와 같은 레포로 통과한다 (offline 이라 fetch 없음)", () => {
  const root = path.join(base, "root-variant");
  const repo = makeRepo(root, ID, { "docs/adr/ADR-M1.md": doc({ id: "ADR-M1", status: "accepted" }, "Variant One") });
  writeConfig(root, [[ID, "git@github.com:ranikun-labs/shared-ai-architecture.git"]]);
  for (const v of [
    "https://github.com/ranikun-labs/shared-ai-architecture",
    "ssh://git@github.com/ranikun-labs/shared-ai-architecture.git",
    "https://x-token:SECRET@github.com/Ranikun-Labs/shared-ai-architecture.git/",
  ]) {
    setOrigin(repo.clone, v);
    const j = JSON.parse(cli(["resolve", "--offline", "--format", "json", "--root", root, "--repos", ID]).out);
    assert.equal(j.coverage[ID].state, "offline", `${v} 가 remote_mismatch 로 잘못 제외됐다`);
  }
});

test("excluded 항목도 verified 를 가진다: offline·stale_clone 은 false, 정상 fetch 는 true, text 는 (미확인) 표시", () => {
  const docs = {
    "docs/adr/ADR-E1.md": doc({ id: "ADR-E1", status: "deprecated" }, "Excluded One"), // deprecated → excluded
    "docs/adr/ADR-E2.md": doc({ id: "ADR-E2", status: "accepted" }, "Effective Two"),
  };
  const rootOk = path.join(base, "root-excl-ok");
  makeRepo(rootOk, ID, docs);
  const ok = JSON.parse(cli(["resolve", "--format", "json", "--root", rootOk, "--repos", ID]).out);
  assert.equal(ok.coverage[ID].state, "ok");
  assert.equal(ok.excluded.find(x => x.id === "ADR-E1").verified, true);

  const rootOff = path.join(base, "root-excl-off");
  makeRepo(rootOff, ID, docs);
  const off = resolveJson(["--root", rootOff, "--repos", ID]);
  assert.equal(off.excluded.find(x => x.id === "ADR-E1").verified, false);

  const rootStale = path.join(base, "root-excl-stale");
  const st = makeRepo(rootStale, ID, docs);
  fs.renameSync(st.bare, `${st.bare}.gone`);
  const stale = JSON.parse(cli(["resolve", "--format", "json", "--root", rootStale, "--repos", ID]).out);
  assert.equal(stale.coverage[ID].state, "stale_clone");
  assert.equal(stale.excluded.find(x => x.id === "ADR-E1").verified, false);

  const text = cli(["resolve", "--offline", "--format", "text", "--root", rootOff, "--repos", ID]).out;
  assert.match(text, /ADR-E1 \(미확인\) — deprecated/);
});

test("클론 경로가 레포 최상위가 아니면(상위 레포의 하위 디렉터리) unreachable 로 제외하고 상위 origin 을 읽지 않는다", () => {
  const root = path.join(base, "root-subdir");
  fs.mkdirSync(path.join(root, ID), { recursive: true }); // 클론 경로 = root/<id>, 상위(root)가 다른 레포다
  git(root, ["init", "-q", "-b", "main"]);
  writeConfig(root, [[ID, "git@github.com:ranikun-labs/shared-ai-architecture.git"]]);
  const r = resolveJson(["--root", root, "--repos", ID]);
  assert.equal(r.coverage[ID].state, "unreachable");
  assert.equal(r.results.length, 0);
  assert.ok(r.warnings.some(w => w.code === "unreachable" && /최상위가 아님/.test(w.message)));
});

// RPL-608: 클론이 없는 새 환경에서 무엇을 어디에 받을지 안내한다. 스스로 받지 않고, JSON stdout·종료 코드는 그대로 둔다.
test("클론 없음 안내: text 는 stdout 에 받기 명령·위치·변경 방법을 내고 자동으로 받지 않는다", () => {
  const root = path.join(base, "root guide");
  makeRepo(root, ID, { "docs/adr/ADR-0001-a.md": doc({ id: "ADR-0001", status: "accepted" }, "Here") });
  writeConfig(root, [...readConfig(root), ["docs-missing", "https://user:s3cret@example.com/o/docs-missing?token=t0k"]]);
  const r = cli(["resolve", "--offline", "--format", "text", "--root", root]);
  assert.equal(r.code, 0);
  assert.ok(r.out.includes(`git clone -- 'https://example.com/o/docs-missing' '${root}/docs-missing'`), r.out);
  assert.match(r.out, /문서 저장소 클론 없음 \(1\/2\): docs-missing/);
  assert.match(r.out, /'문서 없음'이 아니다/);
  assert.match(r.out, /OHMYAI_DOCS_ROOT/);
  assert.match(r.out, /--root/);
  assert.match(r.out, /docs-missing: unreachable/);
  assert.match(r.out, /ADR-0001/, "다른 레포 결과는 그대로 나온다");
  assert.doesNotMatch(r.out + r.err, /s3cret|t0k/);
  assert.doesNotMatch(r.err, /git clone|문서 저장소 클론 없음/, "text 의 받기 안내는 stdout 에만 나온다");
  assert.equal(fs.existsSync(path.join(root, "docs-missing")), false, "CLI 가 스스로 받으면 안 된다");
});

test("저장소 설명: 등록된 저장소는 모두 한 줄 설명이 있고, 안내에서 받는 명령 바로 위에 나온다", () => {
  const real = JSON.parse(fs.readFileSync(path.join(repoRoot, "config", "knowledge-repos.json"), "utf8")).repos;
  assert.deepEqual(real.filter(r => typeof r.about !== "string" || !r.about.trim() || /[\r\n]/.test(r.about)).map(r => r.id), []);
  const root = path.join(base, "root-guide-about");
  fs.mkdirSync(root);
  const file = path.join(root, "repos.json");
  const run = about => {
    fs.writeFileSync(file, JSON.stringify({ repos: [{ id: "docs-missing", about, remote: "https://example.com/o/docs-missing", branch: "main" }] }));
    return spawnSync(process.execPath, [CLI, "knowledge", "resolve", "--offline", "--format", "text", "--root", root], { encoding: "utf8", env: { ...process.env, OHMYAI_KNOWLEDGE_REPO_CONFIG: file } });
  };
  const lines = run("메시징 ADR").stdout.split("\n");
  const at = lines.findIndex(l => l.trim() === "# docs-missing — 메시징 ADR");
  assert.ok(at >= 0, lines.join("\n"));
  assert.match(lines[at + 1], /^ +git clone -- 'https:\/\/example\.com\/o\/docs-missing'/);
  // 줄바꿈이 들어가면 주석을 벗어나 명령처럼 보일 수 있어 거부한다.
  assert.equal(run("설명\n다음 줄").status, 1);
});

test("클론 없음 안내: json 은 stdout 계약을 그대로 두고 stderr 로만 안내한다", () => {
  const root = path.join(base, "root-guide-json");
  fs.mkdirSync(root);
  writeConfig(root, [["docs-missing", "https://example.com/o/docs-missing"]]);
  const r = cli(["resolve", "--offline", "--format", "json", "--root", root]);
  assert.equal(r.code, 0);
  const j = JSON.parse(r.out);
  assert.deepEqual(Object.keys(j), ["schema_version", "query", "coverage", "results", "excluded", "warnings", "note"]);
  assert.deepEqual(j.coverage, { "docs-missing": { state: "unreachable", manifest_sha: null, fetched: false } });
  assert.deepEqual(j.warnings, [{ repo: "docs-missing", code: "unreachable", message: `클론 없음: ${root}/docs-missing` }]);
  assert.match(r.err, /git clone -- 'https:\/\/example\.com\/o\/docs-missing'/);
});

test("클론 없음 안내: 클론이 다 있거나 다른 이유로 unreachable 이면 받기 안내를 내지 않는다", () => {
  const root = path.join(base, "root-guide-none");
  makeRepo(root, ID, { "docs/adr/ADR-0001-a.md": doc({ id: "ADR-0001", status: "accepted" }, "Here") });
  const full = cli(["resolve", "--offline", "--format", "json", "--root", root]);
  assert.doesNotMatch(full.err, /git clone|문서 저장소 클론 없음/);
  fs.mkdirSync(path.join(root, "not-git"));
  writeConfig(root, [...readConfig(root), ["not-git", "https://example.com/o/not-git"]]);
  const r = cli(["resolve", "--offline", "--format", "text", "--root", root]);
  assert.match(r.out, /not-git: unreachable/);
  assert.doesNotMatch(r.out + r.err, /git clone/);
});

test("fetch 실패 stderr 의 자격 정보가 경고에 남지 않는다 (redactText 단위 + 실제 fetch 실패 경로)", () => {
  const sample = "fatal: unable to access 'https://x-token:SECRET@github.com/o/r.git/?token=SECRET2': Failed\nerror: https://u:PW@h/x";
  const red = redactText(sample);
  assert.ok(!red.includes("SECRET") && !red.includes("PW@") && !red.includes("SECRET2"), red);
  assert.match(red, /https:\/\/github\.com\/o\/r\.git\//);

  const root = path.join(base, "root-fetchcred");
  const repo = makeRepo(root, ID, { "docs/adr/ADR-C1.md": doc({ id: "ADR-C1", status: "accepted" }, "Cred One") });
  // 같은 host/path 로 정규화되는 자격 정보 포함 origin. 연결이 거부되는 로컬 포트라 외부 네트워크를 쓰지 않는다.
  const credUrl = "https://x-token:SECRET@127.0.0.1:1/ranikun-labs/shared-ai-architecture.git?token=SECRET2";
  writeConfig(root, [[ID, credUrl]]);
  setOrigin(repo.clone, credUrl);
  const r = cli(["resolve", "--format", "json", "--root", root, "--repos", ID]);
  assert.equal(r.code, 0);
  assert.ok(!r.out.includes("SECRET"), "fetch 실패 경고에 자격 정보가 남았다");
  const j = JSON.parse(r.out);
  assert.equal(j.coverage[ID].state, "stale_clone");
});

test("remote 불일치: 다른 레포를 가리키는 클론은 remote_mismatch 로 제외하고, 경고에 기대·실제값을 자격 정보 없이 남긴다", () => {
  const root = path.join(base, "root-mismatch");
  const repo = makeRepo(root, ID, { "docs/adr/ADR-X1.md": doc({ id: "ADR-X1", status: "accepted" }, "Mismatch One") });
  writeConfig(root, [[ID, "git@github.com:ranikun-labs/shared-ai-architecture.git"]]);
  setOrigin(repo.clone, "https://x-token:SECRET@github.com/ranikun-labs/other-repo");
  const r = cli(["resolve", "--offline", "--format", "json", "--root", root, "--repos", ID]);
  assert.equal(r.code, 0);
  assert.ok(!r.out.includes("SECRET") && !r.err.includes("SECRET"), "자격 정보가 출력에 남았다");
  const j = JSON.parse(r.out);
  assert.equal(j.coverage[ID].state, "remote_mismatch");
  assert.equal(j.results.length, 0);
  const w = j.warnings.find(x => x.code === "remote_mismatch");
  assert.ok(w, "remote_mismatch 경고가 없다");
  assert.match(w.message, /git@github\.com:ranikun-labs\/shared-ai-architecture\.git/);
  assert.match(w.message, /https:\/\/github\.com\/ranikun-labs\/other-repo/);
});

test("origin 없음: remote_mismatch 로 제외한다 (fail-closed)", () => {
  const root = path.join(base, "root-noorigin");
  const repo = makeRepo(root, ID, { "docs/adr/ADR-N1.md": doc({ id: "ADR-N1", status: "accepted" }, "No Origin") });
  git(repo.clone, ["remote", "remove", "origin"]);
  const j = resolveJson(["--root", root, "--repos", ID]);
  assert.equal(j.coverage[ID].state, "remote_mismatch");
  assert.equal(j.results.length, 0);
  assert.ok(j.warnings.some(w => w.code === "remote_mismatch" && /실제: 없음/.test(w.message)));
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
  assert.ok(j.results.every(x => x.verified === true));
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
  assert.match(r.out, /ADR-R11a \(미확인\)/);
});

test("사용 오류 exit 2: --repos 목록 밖 id, 잘못된 --format, --types 값, 위치 인자", () => {
  assert.equal(cli(["resolve", "--offline", "--repos", "no-such-repo"]).code, 2);
  assert.equal(cli(["resolve", "--offline", "--format", "xml"]).code, 2);
  assert.equal(cli(["resolve", "--offline", "--types", "bogus"]).code, 2);
  assert.equal(cli(["resolve", "--offline", "extra-positional"]).code, 2);
});

// RPL-487 계약 고정: 넓게 매칭하고 누락하지 않는다(ADR-0009 §3.1). 다중 단어 topic 이라도 키워드 하나가 맞으면 올라온다(노이즈 허용).
// 정확 ID·uncertain 문서는 누락 없이 남고, 기존 기준선(ADR-0013/0014 partial, auth → ADR-0015 partial·ADR-0019 effective)은 그대로다.
const CONTRACT_FILES = {
  "docs/adr/ADR-0013-boundary.md": doc({ id: "ADR-0013", status: "accepted" }, "Fixture Boundary"), // 정확 ID 대상
  "docs/adr/ADR-T1-notice.md": doc({ id: "ADR-T1", status: "accepted" }, "Local Notice Refresh"), // refresh 한 단어(제목)
  "docs/adr/ADR-T2-deploy.md": doc({ id: "ADR-T2", status: "accepted" }, "Deployment Boundary") + "\n## Policy Boundary\n\n본문\n", // policy 한 단어(소제목)
  "docs/adr/ADR-T3-shared.md": doc({ id: "ADR-T3", status: "accepted" }, "Shared Store Schema") + "\n## 9. Refresh Session Policy\n\n본문\n", // 세 단어(소제목)
  "docs/adr/ADR-P1-comms.md": doc({ id: "ADR-P1", status: "accepted", superseded_scope: "옛 범위", remaining_valid_scope: ["남은 auth 범위"] }, "Platform Comms"), // auth 가 남은 범위에 있는 partial
  "docs/adr/ADR-P2-next.md": doc({ id: "ADR-P2", status: "accepted", supersedes: ["ADR-P1"] }, "Platform Comms Next"),
  "docs/adr/ADR-P3-interim.md": doc({ id: "ADR-P3", status: "accepted" }, "Interim auth"), // auth 제목 effective
  "docs/adr/ADR-U1-stray.md": doc({ id: "ADR-U1" }, "Stray Note"), // status 없음 → uncertain(unmapped_status)
};

test("topic 정확 ID(RPL-487): 다중 단어 topic 에 문서 ID 가 있으면 그 문서가 누락되지 않는다", () => {
  const root = path.join(base, "root-contract-id");
  makeRepo(root, ID, CONTRACT_FILES);
  const r = resolveJson(["--root", root, "--repos", ID, "--topic", "ADR-0013 연결 정책 확인"]);
  assert.ok(r.results.some(x => x.id === "ADR-0013"), "정확 ID 문서가 누락됐다");
});

test("topic uncertain(RPL-487): uncertain 문서는 결과에 남는다(조용히 사라지지 않음)", () => {
  const root = path.join(base, "root-contract-uncertain");
  makeRepo(root, ID, CONTRACT_FILES);
  const r = resolveJson(["--root", root, "--repos", ID, "--topic", "stray alpha beta"]);
  const u = r.results.find(x => x.id === "ADR-U1");
  assert.ok(u, "uncertain 문서가 누락됐다");
  assert.equal(u.eligibility, "uncertain");
  assert.equal(u.reason, "unmapped_status");
});

test("topic 넓은 매칭(RPL-487): 다중 단어 topic 은 키워드 하나만 맞아도 올라온다(누락 없음 계약)", () => {
  const root = path.join(base, "root-contract-broad");
  makeRepo(root, ID, CONTRACT_FILES);
  const ids = t => resolveJson(["--root", root, "--repos", ID, "--topic", t]).results.map(r => r.id).sort();
  assert.deepEqual(ids("Refresh Session Policy"), ["ADR-T1", "ADR-T2", "ADR-T3"], "한 단어만 맞는 문서가 누락됐다");
});

test("topic 기준선(RPL-487): auth → ADR-P1 partial·ADR-P3 effective, 1단어 refresh 결과는 그대로", () => {
  const root = path.join(base, "root-contract-base");
  makeRepo(root, ID, CONTRACT_FILES);
  const auth = resolveJson(["--root", root, "--repos", ID, "--topic", "auth"]);
  assert.deepEqual(auth.results.map(r => r.id).sort(), ["ADR-P1", "ADR-P3"]);
  assert.equal(auth.results.find(r => r.id === "ADR-P1").eligibility, "partial");
  assert.equal(auth.results.find(r => r.id === "ADR-P3").eligibility, "effective");
  const refresh = resolveJson(["--root", root, "--repos", ID, "--topic", "refresh"]).results.map(r => r.id).sort();
  assert.deepEqual(refresh, ["ADR-T1", "ADR-T3"]);
});

// --sort relevance(Owner 승인 2026-12-22): 옵션 없음은 기존과 같고, 켜면 같은 문서 집합에서 맞은 검색어 수 내림차순이다.
// 동점은 기존 상대 순서를 유지한다. topic 이 없으면 순서를 바꾸지 않는다. 잘못된 값은 exit 2다.
test("--sort relevance: 켜면 id 집합·문서 수·coverage·제외·경고는 같고 맞은 검색어 수 내림차순이다", () => {
  const root = path.join(base, "root-sort-on");
  makeRepo(root, ID, CONTRACT_FILES);
  const topic = "Refresh Session Policy";
  const off = resolveJson(["--root", root, "--repos", ID, "--topic", topic]);
  const on = resolveJson(["--root", root, "--repos", ID, "--topic", topic, "--sort", "relevance"]);
  assert.deepEqual(on.results.map(r => r.id).sort(), off.results.map(r => r.id).sort(), "결과 집합이 달라졌다");
  assert.equal(on.results.length, off.results.length);
  assert.deepEqual(on.coverage, off.coverage);
  assert.deepEqual(on.excluded, off.excluded);
  assert.deepEqual(on.warnings, off.warnings);
  const counts = on.results.map(r => r.matched.length);
  for (let i = 1; i < counts.length; i++) assert.ok(counts[i - 1] >= counts[i], `내림차순이 아니다: ${counts}`);
  assert.equal(on.results[0].id, "ADR-T3", "맞은 검색어 3개인 문서가 먼저 와야 한다");
  const tie = x => x.results.filter(r => r.matched.length === 1).map(r => r.id);
  assert.deepEqual(tie(on), tie(off), "동점 문서의 상대 순서가 바뀌었다");
});

test("--sort relevance: 옵션 없음 출력은 기존과 바이트 단위로 같고, topic 없이 옵션만 주면 순서가 그대로다", () => {
  const root = path.join(base, "root-sort-off");
  makeRepo(root, ID, CONTRACT_FILES);
  const plain = cli(["resolve", "--offline", "--format", "json", "--root", root, "--repos", ID, "--topic", "Refresh Session Policy"]);
  const plainAgain = cli(["resolve", "--offline", "--format", "json", "--root", root, "--repos", ID, "--topic", "Refresh Session Policy", "--sort", "relevance"]);
  assert.equal(plain.code, 0);
  assert.notEqual(plainAgain.out, plain.out, "옵션을 켜면 순서가 바뀌어야 한다(이 픽스처에서)");
  const noTopic = cli(["resolve", "--offline", "--format", "json", "--root", root, "--repos", ID]);
  const noTopicSort = cli(["resolve", "--offline", "--format", "json", "--root", root, "--repos", ID, "--sort", "relevance"]);
  assert.equal(noTopicSort.code, 0);
  assert.equal(noTopicSort.out, noTopic.out, "topic 없이 옵션만 줬는데 순서가 바뀌었다");
});

test("--sort: relevance 외 값은 exit 2로 거부한다", () => {
  assert.equal(cli(["resolve", "--offline", "--sort", "score"]).code, 2);
  assert.equal(cli(["resolve", "--offline", "--sort"]).code, 2);
});

test("text: partial 항목만 대체 문서 id 를 덧붙인다(RPL-608)", () => {
  const args = ["resolve", "--offline", "--root", rulesRoot, "--repos", ID];
  const r = cli([...args, "--format", "text"]);
  assert.equal(r.code, 0, r.err);
  const lines = r.out.split("\n");
  assert.match(lines.find(l => l.includes(" ADR-R11a ")), /남은 범위: 남은 범위 하나; 남은 범위 둘 \(대체자: ADR-R11b\)$/);
  // partial 이 아닌 항목 줄에는 붙지 않는다(uncertain 도 superseded_by 를 가진다).
  assert.doesNotMatch(lines.find(l => l.includes(" ADR-R7a ")), /대체자/);
  assert.doesNotMatch(lines.find(l => l.includes(" ADR-R11b ")), /대체자/);
});

test("임시 폴더를 만들 수 없으면 스택 없이 한 줄 오류와 exit 3 으로 끝난다(RPL-608)", () => {
  const r = cli(["resolve", "--offline", "--root", rulesRoot, "--repos", ID], { env: { TMPDIR: path.join(base, "no-such-dir") } });
  assert.equal(r.code, 3, r.err);
  assert.equal(r.out, "", "일부 결과를 출력했다");
  assert.equal(r.err.trim().split("\n").length, 1, r.err);
  assert.match(r.err, /^error: .*ENOENT.*TMPDIR/);
});

// ---------- stdin 끝이 오지 않는 환경 (RPL-608) ----------
// 네트워크를 끈 Codex 샌드박스는 shutdown(2)을 막아, Node 가 input 으로 보낸 stdin 의 끝이 자식에게 가지 않는다.
// PATH 앞에 둔 가짜 git 으로 흉내 낸다. pipe-hang: check-ignore 의 stdin 이 일반 파일이 아니면 멈춘다. always-hang: 항상 멈춘다.
const realGit = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
function fakeGitPath(name, hangWhen) {
  const dir = path.join(base, `fake-${name}`);
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, "git"), `#!/bin/sh\nfor a in "$@"; do\n  if [ "$a" = check-ignore ] && ${hangWhen}; then exec sleep 60; fi\ndone\nexec '${realGit}' "$@"\n`, { mode: 0o755 });
  return `${dir}${path.delimiter}${process.env.PATH}`;
}
const PIPE_HANG = fakeGitPath("pipe-hang", "[ ! -f /dev/stdin ]");
const ALWAYS_HANG = fakeGitPath("always-hang", "true");
const ignoreRoot = path.join(base, "root-ignore");
const ignoreRepo = makeRepo(ignoreRoot, ID, {
  ".gitignore": "docs/adr/ADR-HIDDEN.md\n",
  "docs/adr/ADR-SEEN.md": doc({ id: "ADR-SEEN", status: "accepted" }, "Seen"),
});
// 무시 규칙에 걸리지만 강제로 추적한 문서. 확인을 건너뛰면 목록과 어긋난다.
fs.writeFileSync(path.join(ignoreRepo.work, "docs/adr/ADR-HIDDEN.md"), doc({ id: "ADR-HIDDEN", status: "accepted" }, "Hidden"));
git(ignoreRepo.work, ["add", "-f", "docs/adr/ADR-HIDDEN.md"]);
commitAndPush(ignoreRepo.work, "ignored but tracked");
git(ignoreRepo.clone, ["fetch", "-q", "origin", "main"]);

test("stdin 끝이 오지 않아도 resolve·show 가 멈추지 않고 결과가 같다(RPL-608)", () => {
  const run = (args, PATH) => {
    const r = spawnSync(process.execPath, [CLI, "knowledge", ...args, "--offline", "--root", ignoreRoot, "--repos", ID], {
      encoding: "utf8", timeout: 15000, killSignal: "SIGKILL",
      env: { ...process.env, TMPDIR: tmpDir, OHMYAI_KNOWLEDGE_REPO_CONFIG: configFor(ignoreRoot), PATH },
    });
    assert.equal(r.error, undefined, `멈췄다: ${r.error?.code}`);
    assert.equal(r.status, 0, r.stderr);
    return r.stdout;
  };
  const got = run(["resolve"], PIPE_HANG);
  assert.equal(got, run(["resolve"], process.env.PATH));
  assert.deepEqual(JSON.parse(got).results.map(r => r.id), ["ADR-SEEN"]);
  assert.equal(JSON.parse(got).coverage[ID].state, "offline");
  assert.equal(run(["show", "ADR-SEEN"], PIPE_HANG), run(["show", "ADR-SEEN"], process.env.PATH));
  assert.deepEqual(fs.readdirSync(tmpDir), [], "임시 파일이 남았다");
});

// 이 프로세스 안에서 환경 변수를 잠시 바꿔 부른다.
function withEnv(vars, fn) {
  const saved = Object.fromEntries(Object.keys(vars).map(k => [k, process.env[k]]));
  Object.assign(process.env, vars);
  try {
    return fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

test("무시 규칙 확인이 제한 시간에 걸리면 그 저장소를 확인 못 함으로 빼고 결과를 내지 않는다(RPL-608)", () => {
  const opts = { offline: true, types: ["adr"], includeDraft: false, noPartial: false, ignoreTimeoutMs: 1000 };
  const repo = { id: ID, remote: ignoreRepo.bare, branch: "main" };
  const before = fs.readdirSync(tmpDir);
  const r = withEnv({ PATH: ALWAYS_HANG, TMPDIR: tmpDir }, () => processRepo(repo, ignoreRoot, opts, []));
  assert.equal(r.judged, null);
  assert.equal(r.coverage.state, "unreachable");
  assert.match(r.warnings.at(-1).message, /1초 안에 끝나지 않아.*'문서 없음'이 아니다/);
  assert.deepEqual(fs.readdirSync(tmpDir), before, "임시 파일이 남았다");
});

test("임시 파일을 만들 수 없으면 기존 방식으로 거르고, 그때 멈추면 예외로 끝난다(RPL-608)", () => {
  // 추적 중인 파일은 check-ignore 가 무시로 보지 않으므로 추적하지 않은 파일로 본다.
  fs.writeFileSync(path.join(ignoreRepo.work, ".gitignore"), "local.md\n");
  fs.writeFileSync(path.join(ignoreRepo.work, "local.md"), "# local\n");
  const ignoredOf = (PATH, options) => withEnv({ PATH, TMPDIR: path.join(base, "no-such-dir") }, () => {
    const source = createLocalSource(ignoreRepo.work, options);
    return source.listMarkdown().filter(rel => source.isIgnored(rel, (_, m) => assert.fail(m)));
  });
  assert.deepEqual(ignoredOf(process.env.PATH), ["local.md"]);
  assert.throws(() => ignoredOf(PIPE_HANG, { ignoreTimeoutMs: 1000 }), { code: "IGNORE_CHECK_TIMEOUT" });
});

// ---------- git 실행 실패 (RPL-608) ----------
// 실행 자체가 실패했거나 출력이 잘린 git 은 "없음"이나 정상으로 읽지 않는다. docs-bad 만 실패시키고 docs-good 은 그대로 둔다.
const failRoot = path.join(base, "root-git-fail");
const bad = makeRepo(failRoot, "docs-bad", { ".gitignore": "hidden/\n", "docs/adr/ADR-0001-x.md": doc({ id: "ADR-0001", status: "accepted" }, "Bad repo") });
// 무시 문서의 잘못된 id 는 목록에 오르지 않지만, 거르지 못하면 경고에 경로가 나온다.
fs.mkdirSync(path.join(bad.work, "hidden"));
fs.writeFileSync(path.join(bad.work, "hidden/note.md"), doc({ id: "bad id", status: "accepted" }, "Hidden"));
git(bad.work, ["add", "-f", "hidden/note.md"]);
commitAndPush(bad.work, "ignored but tracked");
git(bad.clone, ["fetch", "-q", "origin", "main"]);
makeRepo(failRoot, "docs-good", { "docs/adr/ADR-0002-y.md": doc({ id: "ADR-0002", status: "accepted" }, "Good repo") });
// 출력 상한을 4KiB 로 줄여 큰 출력을 만들지 않고 넘친 상황을 만든다. 제품 코드에는 상한을 바꾸는 입구를 두지 않는다.
const SMALL_BUFFER = path.join(base, "small-buffer.mjs");
fs.writeFileSync(SMALL_BUFFER, `import cp from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
const real = cp.spawnSync;
cp.spawnSync = (file, args, o) => real(file, args, file === "git" ? { ...o, maxBuffer: 4096 } : o);
syncBuiltinESMExports();
`);
// 앞 프로세스는 0 으로 먼저 끝나고 뒤에서 넘치게 쓴다. 이때 Node 는 error(ENOBUFS)와 함께 status 0 을 준다.
const OVERFLOW = "{ sleep 0.2; head -c 20000 /dev/zero | tr '\\0' x; } & exit 0";
const KILLED = "kill -9 $$";
let fakeSeq = 0;
// when: 셸 조건. $2 는 -C 로 받은 폴더, $3 부터 하위 명령이다.
function failingGit(when, action) {
  const dir = path.join(base, `failing-git-${fakeSeq += 1}`);
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, "git"), `#!/bin/sh\nif ${when}; then ${action}; fi\nexec '${realGit}' "$@"\n`, { mode: 0o755 });
  return `${dir}${path.delimiter}${process.env.PATH}`;
}
function runFail(args, PATH, { small = false } = {}) {
  const r = spawnSync(process.execPath, [...(small ? ["--import", pathToFileURL(SMALL_BUFFER).href] : []), CLI, "knowledge", ...args, "--root", failRoot], {
    encoding: "utf8", env: { ...process.env, OHMYAI_KNOWLEDGE_REPO_CONFIG: configFor(failRoot), PATH },
  });
  return { code: r.status, out: r.stdout, err: r.stderr };
}
const BAD_CLONE = '[ "${2##*/}" = docs-bad ]';
const IN_BAD_TREE = '[ -e "$2/hidden/note.md" ]';

test("git 단계마다 실행 실패·잘린 출력이면 그 저장소만 unreachable 로 빼고 코드별 사유를 낸다", () => {
  const steps = {
    "최상위 확인": `${BAD_CLONE} && [ "$4" = --show-toplevel ]`,
    "원격 주소": `${BAD_CLONE} && [ "$3" = remote ]`,
    "커밋 확인": `${BAD_CLONE} && [ "$4" = --verify ]`,
    "트리 읽기": `${BAD_CLONE} && [ "$3" = read-tree ]`,
    "트리 풀기": `${BAD_CLONE} && [ "$3" = checkout-index ]`,
    "작업 트리 확인": `${IN_BAD_TREE} && [ "$4" = --is-inside-work-tree ]`,
    "무시 확인": `${IN_BAD_TREE} && [ "$3" = check-ignore ]`,
  };
  const actions = [[KILLED, /신호로 중단됨 \(SIGKILL\)/, false], [OVERFLOW, /상한을 넘어 잘림 \(ENOBUFS\)/, true]];
  const problems = [];
  for (const [step, when] of Object.entries(steps)) {
    for (const [action, reason, small] of actions) {
      const r = runFail(["resolve", "--offline"], failingGit(when, action), { small });
      const d = r.out ? JSON.parse(r.out) : null;
      const message = d?.warnings.filter(w => w.repo === "docs-bad").at(-1)?.message ?? r.err;
      const ok = r.code === 0 && d.coverage["docs-bad"].state === "unreachable" && d.coverage["docs-good"].state === "offline"
        && JSON.stringify(d.results.map(x => x.id)) === '["ADR-0002"]' && reason.test(message) && !/hidden\//.test(r.out + r.err);
      if (!ok) problems.push(`${step} / ${reason.source}: ${r.code} ${d?.coverage["docs-bad"].state} ${message}`);
    }
  }
  assert.deepEqual(problems, []);
});

test("git 을 실행할 수 없으면 '클론이 아님'이 아니라 실행 실패로 알린다", () => {
  const empty = path.join(base, "no-git");
  const denied = path.join(base, "denied-git");
  for (const dir of [empty, denied]) fs.mkdirSync(dir);
  fs.writeFileSync(path.join(denied, "git"), "#!/bin/sh\n", { mode: 0o644 });
  for (const [PATH, code] of [[empty, "ENOENT"], [denied, "EACCES"]]) {
    const d = JSON.parse(runFail(["resolve", "--offline"], PATH).out);
    assert.deepEqual(Object.values(d.coverage).map(c => c.state), ["unreachable", "unreachable"]);
    for (const w of d.warnings) {
      assert.match(w.message, new RegExp(`git 실행 실패.*\\(${code}\\)`));
      assert.doesNotMatch(w.message, /클론이 아님/);
    }
  }
});

test("fetch 가 실행에 실패하면 로컬 기준(stale_clone)으로 두고 최신으로 표시하지 않는다", () => {
  for (const [action, small, reason] of [[KILLED, false, /SIGKILL/], [OVERFLOW, true, /ENOBUFS/]]) {
    const d = JSON.parse(runFail(["resolve"], failingGit(`${BAD_CLONE} && [ "$3" = fetch ]`, action), { small }).out);
    assert.deepEqual([d.coverage["docs-bad"].state, d.coverage["docs-bad"].fetched, d.coverage["docs-good"].state], ["stale_clone", false, "ok"]);
    assert.equal(d.results.find(r => r.repo === "docs-bad").verified, false);
    assert.match(d.warnings.find(w => w.code === "stale_clone").message, reason);
  }
});

test("시간 초과 신호를 무시하고 0 으로 끝난 git 도 성공으로 보지 않는다", () => {
  const PATH = failingGit('[ "$3" = slow ]', "trap 'exit 0' TERM; echo partial; sleep 1 & wait");
  const r = withEnv({ PATH }, () => runGitCommand(base, ["slow"], undefined, 200));
  assert.equal(r.error?.code, "ETIMEDOUT");
  assert.equal(r.status, null);
});

test("show 는 잘린 본문을 전체 본문처럼 내지 않고 사유를 알린다", () => {
  const isShow = `${BAD_CLONE} && [ "$3" = show ]`;
  for (const [action, small, reason] of [[OVERFLOW, true, /ENOBUFS/], [KILLED, false, /SIGKILL/]]) {
    const r = runFail(["show", "ADR-0001", "--offline", "--format", "json"], failingGit(isShow, action), { small });
    const d = JSON.parse(r.out);
    assert.deepEqual([r.code, d.read_failed, d.body], [1, true, null]);
    assert.match(d.errors[0], /git 객체 읽기 실패/);
    assert.match(d.errors[0], reason);
  }
});

test("작업 폴더의 manifest 는 무시 확인 출력이 잘리면 조용히 넘기지 않고 경고한다", () => {
  const work = path.join(base, "work-overflow");
  fs.mkdirSync(work);
  git(work, ["init", "-q"]);
  fs.writeFileSync(path.join(work, "ADR-0001-x.md"), doc({ id: "ADR-0001", status: "accepted" }, "x"));
  const r = spawnSync(process.execPath, ["--import", pathToFileURL(SMALL_BUFFER).href, CLI, "knowledge", "manifest", work], { encoding: "utf8", env: { ...process.env, PATH: failingGit('[ "$3" = check-ignore ]', OVERFLOW) } });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout + r.stderr, /ENOBUFS.*: \.gitignore filtering skipped/);
});

fs.rmSync(base, { recursive: true, force: true });
if (failed) {
  console.log(`${failed} test(s) failed`);
  process.exit(1);
}
console.log("all knowledge resolve tests passed");
