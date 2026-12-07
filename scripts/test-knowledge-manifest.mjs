#!/usr/bin/env node
// RPL-295 knowledge manifest/check 테스트: 파일명 id 추론, drift 감지, 구조 오류 실패, 상태값 경고, gitignore·internal 제외.
// 모든 대상은 임시 디렉터리다. 실제 docs 레포는 건드리지 않는다.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLI = path.join(repoRoot, "scripts", "oh-my-ai.mjs");
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "knowledge-manifest-test-")));
let failed = 0;

function cli(args) {
  const r = spawnSync(process.execPath, [CLI, "knowledge", ...args], { encoding: "utf8" });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

function fixture(name, files = {}) {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  spawnSync("git", ["init", "-q", dir]);
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), content);
  }
  return dir;
}

function readManifest(dir) {
  return JSON.parse(fs.readFileSync(path.join(dir, "knowledge-manifest.json"), "utf8"));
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

test("headerless ADR file gets id from filename; adr/README.md is excluded", () => {
  const dir = fixture("infer", {
    "adr/README.md": "# ADR\n색인\n",
    "adr/ADR-0001-first-decision.md": "# 첫 결정\n본문\n",
  });
  const r = cli(["manifest", dir]);
  assert.equal(r.code, 0, r.err);
  const m = JSON.parse(r.out);
  assert.equal(m.documents.length, 1, JSON.stringify(m.documents));
  const d = m.documents[0];
  assert.equal(d.id, "ADR-0001");
  assert.equal(d.type, "adr");
  assert.equal(d.id_source, "filename");
  assert.equal(d.path, "adr/ADR-0001-first-decision.md");
  assert.match(r.err, /coverage: 정본 후보 2개 중 1개 목록화/);
});

test("drift: apply -> PASS, status edit -> FAIL(drift), apply -> PASS", () => {
  const dir = fixture("drift", {
    "adr/ADR-0001-x.md": "---\nid: ADR-0001\ntype: adr\nstatus: draft\n---\n# x\n",
  });
  assert.equal(cli(["check", dir]).code, 1, "no manifest yet must fail");
  const apply = cli(["manifest", dir, "--apply"]);
  assert.equal(apply.code, 0, apply.err);
  assert.equal(cli(["check", dir]).code, 0);
  const p = path.join(dir, "adr/ADR-0001-x.md");
  fs.writeFileSync(p, fs.readFileSync(p, "utf8").replace("status: draft", "status: accepted"));
  const bad = cli(["check", dir]);
  assert.equal(bad.code, 1);
  assert.match(bad.err, /drift/);
  assert.equal(cli(["manifest", dir, "--apply"]).code, 0);
  assert.equal(cli(["check", dir]).code, 0);
});

test("duplicate id: manifest exits 1 and writes nothing", () => {
  const dir = fixture("dup", {
    "docs/a.md": "---\nid: SPEC-1\n---\n",
    "docs/b.md": "---\nid: SPEC-1\n---\n",
  });
  const r = cli(["manifest", dir, "--apply"]);
  assert.equal(r.code, 1);
  assert.match(r.err, /duplicate id "SPEC-1"/);
  assert.equal(fs.existsSync(path.join(dir, "knowledge-manifest.json")), false);
  assert.equal(cli(["check", dir]).code, 1);
});

test("supersedes pointing to a missing id: exit 1", () => {
  const dir = fixture("dangling", {
    "adr/ADR-0002-new.md": "---\nid: ADR-0002\ntype: adr\nstatus: accepted\nsupersedes: [ADR-0999]\n---\n",
  });
  const r = cli(["manifest", dir]);
  assert.equal(r.code, 1);
  assert.match(r.err, /supersedes "ADR-0999" which is not in the manifest/);
});

test("recorded superseded_by mismatch fails; matching value passes; annotated supersedes computes backlink", () => {
  const old = "---\nid: ADR-0001\ntype: adr\nstatus: superseded\nsuperseded_by: [ADR-0009]\n---\n";
  const newer = "---\nid: ADR-0002\ntype: adr\nstatus: accepted\nsupersedes: [\"ADR-0001 (partial; 범위 일부)\"]\n---\n";
  const mismatch = fixture("sb-mismatch", { "adr/ADR-0001-old.md": old, "adr/ADR-0002-new.md": newer });
  const bad = cli(["manifest", mismatch]);
  assert.equal(bad.code, 1);
  assert.match(bad.err, /recorded superseded_by \[ADR-0009\] != computed \[ADR-0002\]/);

  const okDir = fixture("sb-ok", {
    "adr/ADR-0001-old.md": old.replace("ADR-0009", "ADR-0002"),
    "adr/ADR-0002-new.md": newer,
  });
  const ok = cli(["manifest", okDir, "--apply"]);
  assert.equal(ok.code, 0, ok.err);
  const m = readManifest(okDir);
  const byId = Object.fromEntries(m.documents.map(d => [d.id, d]));
  assert.deepEqual(byId["ADR-0001"].superseded_by, ["ADR-0002"]);
  assert.deepEqual(byId["ADR-0002"].supersedes, ["ADR-0001"]);
  assert.equal(cli(["check", okDir]).code, 0);
});

test("empty recorded superseded_by ([]) that disagrees with computed value fails; absent key passes", () => {
  const newer = "---\nid: ADR-0002\ntype: adr\nstatus: accepted\nsupersedes: [ADR-0001]\n---\n";
  const emptyKey = "---\nid: ADR-0001\ntype: adr\nstatus: superseded\nsuperseded_by: []\n---\n";
  const bad = cli(["manifest", fixture("sb-empty", { "adr/ADR-0001-old.md": emptyKey, "adr/ADR-0002-new.md": newer })]);
  assert.equal(bad.code, 1);
  assert.match(bad.err, /adr\/ADR-0001-old\.md: recorded superseded_by \[\] != computed \[ADR-0002\]/);

  const noKey = "---\nid: ADR-0001\ntype: adr\nstatus: superseded\n---\n";
  const ok = cli(["manifest", fixture("sb-nokey", { "adr/ADR-0001-old.md": noKey, "adr/ADR-0002-new.md": newer })]);
  assert.equal(ok.code, 0, ok.err);
});

test("unmapped status: exit 0 with warning and status_raw kept; EFFECTIVE maps to accepted", () => {
  const dir = fixture("status", {
    "docs/spec-a.md": "---\nid: spec.a\nstatus: in_review\n---\n",
    "docs/spec-b.md": "---\nid: spec.b\ndocument_status: EFFECTIVE\n---\n",
  });
  const r = cli(["manifest", dir]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.err, /warning: docs\/spec-a\.md: status "in_review" has no mapping/);
  const m = JSON.parse(r.out);
  const byId = Object.fromEntries(m.documents.map(d => [d.id, d]));
  assert.equal(byId["spec.a"].status, null);
  assert.equal(byId["spec.a"].status_raw, "in_review");
  assert.equal(byId["spec.b"].status, "accepted");
  assert.equal(byId["spec.b"].status_raw, "EFFECTIVE");
});

test("gitignored and internal:true documents are excluded; coverage line reports counts", () => {
  const dir = fixture("exclude", {
    ".gitignore": "scratch/\n",
    "scratch/ADR-0050-draft.md": "---\nid: ADR-0050\n---\n",
    "docs/spec-pub.md": "---\nid: spec.pub\nstatus: accepted\n---\n",
    "docs/spec-private.md": "---\nid: spec.private\ninternal: true\n---\n",
    "templates/knowledge-frontmatter.md": "---\nid: TEMPLATE\n---\n",
  });
  const r = cli(["manifest", dir]);
  assert.equal(r.code, 0, r.err);
  const m = JSON.parse(r.out);
  assert.deepEqual(m.documents.map(d => d.id), ["spec.pub"]);
  // 후보 = gitignore 제외 후 2개(spec-pub, spec-private), internal 은 후보 수에서도 뺀다 → 1개 중 1개
  assert.match(r.err, /coverage: 정본 후보 1개 중 1개 목록화 \(머리말 1, 파일명 추론 0; gitignore 제외 1, internal 제외 1\)/);
});

fs.rmSync(root, { recursive: true, force: true });
if (failed) {
  console.log(`${failed} test(s) failed`);
  process.exit(1);
}
console.log("all knowledge manifest tests passed");
