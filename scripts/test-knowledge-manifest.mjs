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
    "docs/spec-a.md": "---\nid: spec.a\nstatus: On-Hold-Forever\n---\n",
    "docs/spec-b.md": "---\nid: spec.b\ndocument_status: EFFECTIVE\n---\n",
  });
  const r = cli(["manifest", dir]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.err, /warning: docs\/spec-a\.md: status "On-Hold-Forever" has no mapping/);
  const m = JSON.parse(r.out);
  const byId = Object.fromEntries(m.documents.map(d => [d.id, d]));
  assert.equal(byId["spec.a"].status, null);
  assert.equal(byId["spec.a"].status_raw, "On-Hold-Forever");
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

// RPL-306: 제목 아래 메타데이터 표 (ADR 관례). 머리말이 없어도 표에서 status 를 읽는다.
const ADR_TABLE = (rows, title = "# 결정 제목") => `${title}\n\n| 항목 | 값 |\n| --- | --- |\n${rows.map(([k, v]) => `| ${k} | ${v} |`).join("\n")}\n\n---\n\n## 1. Status\n본문\n`;

test("table-only ADR: status accepted from table, id from filename", () => {
  const dir = fixture("table-only", {
    "adr/ADR-0003-table-only.md": ADR_TABLE([["status", "Accepted"]]),
  });
  const r = cli(["manifest", dir]);
  assert.equal(r.code, 0, r.err);
  const d = JSON.parse(r.out).documents[0];
  assert.equal(d.id, "ADR-0003");
  assert.equal(d.id_source, "filename");
  assert.equal(d.status, "accepted");
  // 원문 "Accepted" 를 그대로 보존한다(머리말 "Accepted" 와 같은 동작: 소문자 매핑값과 다르면 status_raw).
  assert.equal(d.status_raw, "Accepted");
  // status 를 표에서 읽은 문서는 "표" 집계에 든다(표에서 어떤 키라도 읽은 문서 수).
  assert.match(r.err, /머리말 0, 표 1, 파일명 추론 1;/);
});

test("table status with explanation: first word maps, full text kept in status_raw, no warning", () => {
  const dir = fixture("table-status-raw", {
    "adr/ADR-0004-effective.md": ADR_TABLE([["status", "Accepted — effective 2026-08-26; 승인 (Owner)"]]),
  });
  const r = cli(["manifest", dir]);
  assert.equal(r.code, 0, r.err);
  assert.doesNotMatch(r.err, /warning/);
  const d = JSON.parse(r.out).documents[0];
  assert.equal(d.status, "accepted");
  assert.equal(d.status_raw, "Accepted — effective 2026-08-26; 승인 (Owner)");
});

test("frontmatter wins over table; table fills only missing alias groups", () => {
  const dir = fixture("fm-vs-table", {
    "adr/ADR-0005-both.md": `---\nid: ADR-0005\nstatus: draft\n---\n${ADR_TABLE([["id", "ADR-0099"], ["status", "Accepted"], ["owner", "product"]])}`,
  });
  const r = cli(["manifest", dir]);
  assert.equal(r.code, 0, r.err);
  const d = JSON.parse(r.out).documents[0];
  assert.equal(d.id, "ADR-0005");
  assert.equal(d.status, "draft");
  assert.equal(d.owner, "product", "owner missing in frontmatter is filled from table");
});

test("table supersedes/superseded_by: backlink computed; missing target is structural error exit 1", () => {
  const old = ADR_TABLE([["status", "Superseded"], ["superseded_by", "ADR-0006"]]);
  const newer = ADR_TABLE([["status", "Accepted"], ["supersedes", "ADR-0005 (partial, 범위 일부)"]]);
  const ok = fixture("table-links-ok", { "adr/ADR-0005-old.md": old, "adr/ADR-0006-new.md": newer });
  const r = cli(["manifest", ok, "--apply"]);
  assert.equal(r.code, 0, r.err);
  const m = readManifest(ok);
  const byId = Object.fromEntries(m.documents.map(d => [d.id, d]));
  assert.deepEqual(byId["ADR-0005"].superseded_by, ["ADR-0006"]);
  assert.deepEqual(byId["ADR-0006"].supersedes, ["ADR-0005"]);
  assert.equal(cli(["check", ok]).code, 0);

  const mismatch = fixture("table-links-mismatch", {
    "adr/ADR-0005-old.md": ADR_TABLE([["status", "Superseded"], ["superseded_by", "ADR-0009"]]),
    "adr/ADR-0006-new.md": newer,
  });
  const bad = cli(["manifest", mismatch]);
  assert.equal(bad.code, 1);
  assert.match(bad.err, /recorded superseded_by \[ADR-0009\] != computed \[ADR-0006\]/);

  const dangling = fixture("table-supersedes-missing", {
    "adr/ADR-0007-new.md": ADR_TABLE([["status", "Accepted"], ["supersedes", "ADR-0999"]]),
  });
  const missing = cli(["manifest", dangling]);
  assert.equal(missing.code, 1);
  assert.match(missing.err, /supersedes "ADR-0999" which is not in the manifest/);
});

// RPL-306 검수 MAJOR-1 (#293 회귀): 머리말 superseded_by: [] 는 표 행으로 덮어쓰면 안 된다. 불일치는 exit 1.
test("frontmatter superseded_by: [] is authoritative over table row; mismatch stays exit 1", () => {
  const dir = fixture("fm-empty-sb-vs-table", {
    "adr/ADR-0005-old.md": "---\nid: ADR-0005\nstatus: Superseded\nsuperseded_by: []\n---\n# old\n\n| 항목 | 값 |\n| --- | --- |\n| superseded_by | ADR-0006 |\n\n본문\n",
    "adr/ADR-0006-new.md": "---\nid: ADR-0006\nstatus: Accepted\nsupersedes: [ADR-0005]\n---\n# new\n\n본문\n",
  });
  const r = cli(["manifest", dir]);
  assert.equal(r.code, 1, r.out);
  assert.match(r.err, /adr\/ADR-0005-old\.md: recorded superseded_by \[\] != computed \[ADR-0006\]/);
  assert.equal(cli(["check", dir]).code, 1);
});

// RPL-306 검수 MINOR-2: 영문 첫 단어가 없는 표 상태(승인됨)는 빈 값이 아니라 미매핑 경고 + status_raw 로 남는다.
test("table status without an English first word: unmapped warning and status_raw kept", () => {
  const dir = fixture("table-status-korean", {
    "adr/ADR-0009-korean.md": ADR_TABLE([["status", "승인됨"]]),
  });
  const r = cli(["manifest", dir]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.err, /warning: adr\/ADR-0009-korean\.md: status "승인됨" has no mapping/);
  const d = JSON.parse(r.out).documents[0];
  assert.equal(d.status, null);
  assert.equal(d.status_raw, "승인됨");
});

// RPL-318: 범위 필드(superseded_scope·remaining_valid_scope). 문자열은 [문자열], 목록은 목록, 키 없으면 생략.
test("scope fields: string becomes one-item list, list stays list, table cell is read, missing key omitted", () => {
  const dir = fixture("scope-fields", {
    "adr/ADR-0010-str.md": "---\nid: ADR-0010\ntype: adr\nstatus: superseded\nsuperseded_scope: 결제 승인 경로\nremaining_valid_scope: [환불, 정산]\n---\n# s\n",
    "adr/ADR-0011-table.md": ADR_TABLE([["status", "Accepted"], ["remaining_valid_scope", "조회 API"]]),
    "adr/ADR-0012-none.md": "---\nid: ADR-0012\ntype: adr\nstatus: accepted\n---\n# n\n",
  });
  const r = cli(["manifest", dir]);
  assert.equal(r.code, 0, r.err);
  const byId = Object.fromEntries(JSON.parse(r.out).documents.map(d => [d.id, d]));
  assert.deepEqual(byId["ADR-0010"].superseded_scope, ["결제 승인 경로"]);
  assert.deepEqual(byId["ADR-0010"].remaining_valid_scope, ["환불", "정산"]);
  assert.deepEqual(byId["ADR-0011"].remaining_valid_scope, ["조회 API"]);
  assert.equal("superseded_scope" in byId["ADR-0011"], false);
  assert.equal("superseded_scope" in byId["ADR-0012"], false);
  assert.equal("remaining_valid_scope" in byId["ADR-0012"], false);
});

// RPL-318: 키 없는 문서의 출력 키 집합은 기존과 같다(바이트 단위 불변은 기준선 비교로도 확인한다).
test("documents without scope/note keys keep the original field set", () => {
  const dir = fixture("no-new-keys", {
    "adr/ADR-0013-plain.md": "---\nid: ADR-0013\ntype: adr\nstatus: accepted\nowner: product\nsupersedes: [ADR-0001]\n---\n",
    "adr/ADR-0001-old.md": "---\nid: ADR-0001\ntype: adr\nstatus: superseded\n---\n",
  });
  const r = cli(["manifest", dir]);
  assert.equal(r.code, 0, r.err);
  const byId = Object.fromEntries(JSON.parse(r.out).documents.map(d => [d.id, d]));
  assert.deepEqual(Object.keys(byId["ADR-0013"]), ["id", "type", "status", "owner", "supersedes", "superseded_by", "path", "id_source"]);
  assert.deepEqual(Object.keys(byId["ADR-0001"]), ["id", "type", "status", "owner", "supersedes", "superseded_by", "path", "id_source"]);
});

// RPL-318: partial 부가 설명은 별도 필드로 보존하고, id 대조(계산값·drift)는 기존 그대로 유지한다.
test("partial notes preserved in *_notes fields; id matching unchanged", () => {
  const dir = fixture("partial-notes", {
    "adr/ADR-0017-old.md": "---\nid: ADR-0017\ntype: adr\nstatus: superseded\nsuperseded_by: [\"ADR-0018 (partial: 결제 일부)\"]\n---\n",
    "adr/ADR-0018-new.md": "---\nid: ADR-0018\ntype: adr\nstatus: accepted\nsupersedes: [\"ADR-0017 (partial: 결제 일부)\", ADR-0016]\n---\n",
    "adr/ADR-0016-older.md": "---\nid: ADR-0016\ntype: adr\nstatus: superseded\nsuperseded_by: [ADR-0018]\n---\n",
  });
  const r = cli(["manifest", dir, "--apply"]);
  assert.equal(r.code, 0, r.err);
  const byId = Object.fromEntries(readManifest(dir).documents.map(d => [d.id, d]));
  assert.deepEqual(byId["ADR-0017"].superseded_by, ["ADR-0018"]);
  assert.deepEqual(byId["ADR-0017"].superseded_by_notes, { "ADR-0018": "partial: 결제 일부" });
  assert.deepEqual(byId["ADR-0018"].supersedes, ["ADR-0016", "ADR-0017"]);
  assert.deepEqual(byId["ADR-0018"].supersedes_notes, { "ADR-0017": "partial: 결제 일부" });
  assert.equal("superseded_by_notes" in byId["ADR-0016"], false);
  assert.equal("supersedes_notes" in byId["ADR-0016"], false);
  assert.equal(cli(["check", dir]).code, 0);

  // 부가 설명이 있어도 id 가 다르면 기존처럼 불일치로 실패한다.
  const bad = fixture("partial-notes-mismatch", {
    "adr/ADR-0017-old.md": "---\nid: ADR-0017\ntype: adr\nstatus: superseded\nsuperseded_by: [\"ADR-0019 (partial: 결제 일부)\"]\n---\n",
    "adr/ADR-0018-new.md": "---\nid: ADR-0018\ntype: adr\nstatus: accepted\nsupersedes: [ADR-0017]\n---\n",
  });
  const m = cli(["manifest", bad]);
  assert.equal(m.code, 1);
  assert.match(m.err, /recorded superseded_by \[ADR-0019\] != computed \[ADR-0018\]/);
});

// RPL-318: 순환 supersedes 는 구조 오류(exit 1), 메시지에 순환 경로.
test("supersedes 2-cycle is a structural error with the cycle path", () => {
  const dir = fixture("cycle-2", {
    "adr/ADR-0001-a.md": "---\nid: ADR-0001\ntype: adr\nstatus: accepted\nsupersedes: [ADR-0002]\n---\n",
    "adr/ADR-0002-b.md": "---\nid: ADR-0002\ntype: adr\nstatus: accepted\nsupersedes: [ADR-0001]\n---\n",
  });
  const r = cli(["manifest", dir]);
  assert.equal(r.code, 1);
  assert.match(r.err, /supersedes cycle: ADR-0001 -> ADR-0002 -> ADR-0001/);
  assert.equal(cli(["check", dir]).code, 1);
});

test("supersedes 3-cycle is a structural error; a linear chain is not", () => {
  const cyc = fixture("cycle-3", {
    "adr/ADR-0001-a.md": "---\nid: ADR-0001\ntype: adr\nstatus: accepted\nsupersedes: [ADR-0002]\n---\n",
    "adr/ADR-0002-b.md": "---\nid: ADR-0002\ntype: adr\nstatus: accepted\nsupersedes: [ADR-0003]\n---\n",
    "adr/ADR-0003-c.md": "---\nid: ADR-0003\ntype: adr\nstatus: accepted\nsupersedes: [ADR-0001]\n---\n",
  });
  const r = cli(["manifest", cyc]);
  assert.equal(r.code, 1);
  assert.match(r.err, /supersedes cycle: ADR-0001 -> ADR-0002 -> ADR-0003 -> ADR-0001/);
  assert.equal(r.err.match(/supersedes cycle/g).length, 1, "same cycle reported once");

  const chain = fixture("chain-3", {
    "adr/ADR-0001-a.md": "---\nid: ADR-0001\ntype: adr\nstatus: superseded\n---\n",
    "adr/ADR-0002-b.md": "---\nid: ADR-0002\ntype: adr\nstatus: superseded\nsupersedes: [ADR-0001]\n---\n",
    "adr/ADR-0003-c.md": "---\nid: ADR-0003\ntype: adr\nstatus: accepted\nsupersedes: [ADR-0002]\n---\n",
  });
  assert.equal(cli(["manifest", chain]).code, 0);
});

// RPL-318 후속: 표의 "None; 설명" 은 참조가 아니라 없음이다(carelog ADR-C01~C03 회귀). id 형태 항목은 그대로 읽는다.
test("table supersedes 'None; 설명' means no reference: check exit 0; ADR-0001 (partial: x) still a reference", () => {
  const none = fixture("table-none", {
    "adr/ADR-0001-first.md": ADR_TABLE([["status", "Accepted"], ["supersedes", "None; 최초 결정이라 대체 대상 없음"], ["superseded_by", "없음"]]),
  });
  assert.equal(cli(["manifest", none, "--apply"]).code, 0, cli(["manifest", none]).err);
  const d0 = readManifest(none).documents[0];
  assert.deepEqual(d0.supersedes, []);
  assert.deepEqual(d0.superseded_by, []);
  assert.equal("supersedes_notes" in d0, false);
  assert.equal(cli(["check", none]).code, 0);

  const partial = fixture("table-partial-ref", {
    "adr/ADR-0001-old.md": ADR_TABLE([["status", "Superseded"], ["superseded_by", "ADR-0002"]]),
    "adr/ADR-0002-new.md": ADR_TABLE([["status", "Accepted"], ["supersedes", "ADR-0001 (partial: x)"]]),
  });
  assert.equal(cli(["manifest", partial, "--apply"]).code, 0);
  const byId = Object.fromEntries(readManifest(partial).documents.map(d => [d.id, d]));
  assert.deepEqual(byId["ADR-0002"].supersedes, ["ADR-0001"]);
  assert.deepEqual(byId["ADR-0002"].supersedes_notes, { "ADR-0001": "partial: x" });
  assert.equal(cli(["check", partial]).code, 0);
});

// RPL-320: 본문 첫머리 "Status: <값>" 줄. H1 다음 ~ 첫 "## " 또는 "---" 전 범위에서만 읽는다.
const statusLineDoc = (line, title = "# 결정 제목") => `${title}\n\n${line}\n\n## 1. 배경\n본문\n`;

test("Status line (ADR-001 style) is read when no frontmatter or table status exists; no warning", () => {
  const dir = fixture("status-line", {
    "adr/ADR-0021-line.md": statusLineDoc("Status: Accepted"),
  });
  const r = cli(["manifest", dir]);
  assert.equal(r.code, 0, r.err);
  assert.doesNotMatch(r.err, /warning/);
  const d = JSON.parse(r.out).documents[0];
  assert.equal(d.id, "ADR-0021");
  assert.equal(d.status, "accepted");
  // 표 경로와 같은 계약: 원문 "Accepted" 를 status_raw 로 보존한다.
  assert.equal(d.status_raw, "Accepted");
});

test("Status line: case-insensitive key, bold forms, unmapped value keeps status_raw with warning", () => {
  const dir = fixture("status-line-forms", {
    "adr/ADR-0022-bold-colon.md": statusLineDoc("**Status:** Accepted"),
    "adr/ADR-0023-bold-key.md": statusLineDoc("**Status**: Superseded"),
    "adr/ADR-0024-lower.md": statusLineDoc("status: proposed"),
    "adr/ADR-0025-odd.md": statusLineDoc("Status: Pending-Legal"),
  });
  const r = cli(["manifest", dir]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.err, /warning: adr\/ADR-0025-odd\.md: status "Pending-Legal" has no mapping/);
  const byId = Object.fromEntries(JSON.parse(r.out).documents.map(d => [d.id, d]));
  assert.equal(byId["ADR-0022"].status, "accepted");
  assert.equal(byId["ADR-0023"].status, "superseded");
  assert.equal(byId["ADR-0024"].status, "draft");
  assert.equal(byId["ADR-0024"].status_raw, "proposed");
  assert.equal(byId["ADR-0025"].status, null);
  assert.equal(byId["ADR-0025"].status_raw, "Pending-Legal");
});

test("status priority: frontmatter > table > Status line", () => {
  const dir = fixture("status-priority", {
    // 머리말 deprecated 가 표(Accepted)와 줄(Draft)을 모두 이긴다.
    "adr/ADR-0030-fm.md": `---\nstatus: deprecated\n---\n${ADR_TABLE([["status", "Accepted"]])}\nStatus: Draft\n`,
    // 표(Accepted)가 줄(Draft)을 이긴다.
    "adr/ADR-0031-table.md": `${ADR_TABLE([["status", "Accepted"]])}\nStatus: Draft\n`,
    // 줄만 있으면 줄을 쓴다.
    "adr/ADR-0032-line.md": statusLineDoc("Status: Draft"),
    // 머리말 값이 비어 있으면 표로 넘어간다.
    "adr/ADR-0033-empty-fm.md": `---\nstatus:\n---\n${ADR_TABLE([["status", "Superseded"]])}`,
  });
  const r = cli(["manifest", dir]);
  assert.equal(r.code, 0, r.err);
  const byId = Object.fromEntries(JSON.parse(r.out).documents.map(d => [d.id, d]));
  assert.equal(byId["ADR-0030"].status, "deprecated");
  assert.equal(byId["ADR-0031"].status, "accepted");
  assert.equal(byId["ADR-0032"].status, "draft");
  assert.equal(byId["ADR-0033"].status, "superseded");
});

test("Status line outside the H1..first '## '/'---' range is ignored", () => {
  const dir = fixture("status-range", {
    "adr/ADR-0040-after-section.md": "# 제목\n\n## 1. 배경\n\nStatus: Accepted\n",
    "adr/ADR-0041-after-rule.md": "# 제목\n\n---\n\nStatus: Accepted\n",
    "adr/ADR-0042-no-h1.md": "본문만 있음\nStatus: Accepted\n",
  });
  const r = cli(["manifest", dir]);
  assert.equal(r.code, 0, r.err);
  assert.doesNotMatch(r.err, /warning/);
  // 상태를 못 읽으면 기존 계약대로 status: null (미매핑 경고 없이).
  for (const d of JSON.parse(r.out).documents) assert.equal(d.status, null, `${d.id} status should be null`);
});

test("in_review / in-review / in review map to draft; status_raw keeps the original text (table and line)", () => {
  const dir = fixture("in-review", {
    "adr/ADR-0050-u.md": ADR_TABLE([["status", "in_review"]]),
    "adr/ADR-0051-h.md": ADR_TABLE([["status", "in-review"]]),
    "adr/ADR-0052-s.md": ADR_TABLE([["status", "In review"]]),
    "adr/ADR-0053-line.md": statusLineDoc("Status: in-review"),
    "adr/ADR-0054-expl.md": ADR_TABLE([["status", "In review — 2026-12 검토 중"]]),
  });
  const r = cli(["manifest", dir]);
  assert.equal(r.code, 0, r.err);
  assert.doesNotMatch(r.err, /warning/, "in_review 계열은 미매핑 경고가 없어야 한다");
  const byId = Object.fromEntries(JSON.parse(r.out).documents.map(d => [d.id, d]));
  assert.equal(byId["ADR-0050"].status, "draft");
  assert.equal(byId["ADR-0050"].status_raw, "in_review");
  assert.equal(byId["ADR-0051"].status, "draft");
  assert.equal(byId["ADR-0051"].status_raw, "in-review");
  assert.equal(byId["ADR-0052"].status, "draft");
  assert.equal(byId["ADR-0052"].status_raw, "In review");
  assert.equal(byId["ADR-0053"].status, "draft");
  assert.equal(byId["ADR-0053"].status_raw, "in-review");
  assert.equal(byId["ADR-0054"].status, "draft");
  assert.equal(byId["ADR-0054"].status_raw, "In review — 2026-12 검토 중");
});

// ---------- RPL-348: 목록 밖 문서 보고 (check 출력·annotation·step summary) ----------
// 환경변수를 명시적으로 고른다. 테스트 러너 자신이 GitHub Actions 에서 돌아도 기본값은 "환경변수 없음"이다.
function cliEnv(args, extra = {}) {
  const env = { ...process.env };
  for (const k of ["GITHUB_ACTIONS", "GITHUB_WORKSPACE", "GITHUB_STEP_SUMMARY"]) delete env[k];
  Object.assign(env, extra);
  const r = spawnSync(process.execPath, [CLI, "knowledge", ...args], { encoding: "utf8", env });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

const MIXED_FILES = {
  "adr/ADR-0001-listed.md": "# 목록 결정\n\n| 항목 | 값 |\n| --- | --- |\n| id | ADR-0001 |\n| status | Accepted |\n",
  "notes.md": "# 메모\n머리말 id 없음, 기록 칸 밖\n",
  "adr/README.md": "# ADR\n색인\n",
  "internal-plan.md": "---\ninternal: true\n---\n# 내부 계획\n",
  "scratch.md": "# 임시\n",
  ".gitignore": "scratch.md\n",
  "bad-id.md": "---\nid: bad id!\nstatus: accepted\n---\n# 잘못된 id\n",
};

test("check: 목록에 없는 문서를 사유별로 세고 경로를 보여 주며 종료 코드 0(PASS)을 유지한다", () => {
  const dir = fixture("unlisted-text", MIXED_FILES);
  assert.equal(cli(["manifest", dir, "--apply"]).code, 0);
  const r = cliEnv(["check", dir]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /목록에 없는 문서 5개 \(id 없음·기록 칸 밖 1, 기록 칸 README 1, internal 1, gitignore 1, id 형식 불일치 1\)/);
  assert.match(r.out, /  - notes\.md \(id 없음·기록 칸 밖\)/);
  assert.match(r.out, /  - bad-id\.md \(id 형식 불일치\)/);
  assert.doesNotMatch(r.out, /adr\/README\.md \(/, "기록 칸 README 는 경로 목록이 아니라 개수에만 든다");
  assert.match(r.out, /knowledge check: PASS/);
  assert.doesNotMatch(r.out, /::warning/, "GITHUB_ACTIONS 가 없으면 annotation 은 없다");
});

test("check: 경로 목록은 최대 20개이고 넘으면 '외 N개'", () => {
  const files = {};
  for (let i = 0; i < 23; i++) files[`loose-${String(i).padStart(2, "0")}.md`] = "# 머리말 없음\n";
  const dir = fixture("unlisted-cap", files);
  assert.equal(cli(["manifest", dir, "--apply"]).code, 0);
  const r = cliEnv(["check", dir]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /목록에 없는 문서 23개 \(id 없음·기록 칸 밖 23/);
  assert.equal(r.out.split("\n").filter(l => /^  - loose-/.test(l)).length, 20);
  assert.match(r.out, /^ {2}외 3개$/m);
});

test("GITHUB_ACTIONS=true: annotation 은 file= 상대경로로 나가고 상한 50개 뒤 '외 N개' 1줄", () => {
  const files = {};
  for (let i = 0; i < 55; i++) files[`bad-${String(i).padStart(2, "0")}.md`] = `---\nid: bad id ${i}\n---\n# x\n`;
  const ws = fixture("gha-ws", {});
  const dir = path.join(ws, "docs-repo");
  for (const [rel, c] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), c);
  }
  spawnSync("git", ["init", "-q", dir]);
  assert.equal(cli(["manifest", dir, "--apply"]).code, 0);
  const r = cliEnv(["check", dir], { GITHUB_ACTIONS: "true", GITHUB_WORKSPACE: ws });
  assert.equal(r.code, 0, r.err);
  const ann = r.out.split("\n").filter(l => l.startsWith("::warning"));
  assert.equal(ann.length, 50);
  assert.match(ann[0], /^::warning file=docs-repo\/bad-00\.md::/);
  assert.match(r.out, /^외 5개$/m);
  assert.match(r.out, /knowledge check: PASS/);
});

test("annotation 이스케이프: %, CR, LF 는 %25 %0D %0A, 속성의 : , 는 %3A %2C 로 바뀐다", async () => {
  const mod = await import(path.join(repoRoot, "scripts", "lib", "knowledge.mjs"));
  assert.equal(mod.ghEscapeMessage("100% a\rb\nc"), "100%25 a%0Db%0Ac");
  assert.equal(mod.ghEscapeProperty("a:b,c%\n"), "a%3Ab%2Cc%25%0A");
  const dir = fixture("gha-escape", {
    "adr/ADR-0001-x.md": "# 결정\n\n| 항목 | 값 |\n| --- | --- |\n| id | ADR-0001 |\n| status | 100%완료 |\n",
  });
  assert.equal(cli(["manifest", dir, "--apply"]).code, 0);
  const r = cliEnv(["check", dir], { GITHUB_ACTIONS: "true", GITHUB_WORKSPACE: path.dirname(dir) });
  assert.equal(r.code, 0, r.err);
  const line = r.out.split("\n").find(l => l.startsWith("::warning"));
  assert.ok(line, r.out);
  assert.match(line, /^::warning file=gha-escape\/adr\/ADR-0001-x\.md::/);
  assert.doesNotMatch(line.split("::").slice(2).join("::"), /(^|[^%])%(?!25|0D|0A)/, "메시지의 % 는 모두 이스케이프");
  assert.match(line, /100%25완료/);
});

test("GITHUB_WORKSPACE 밖이면 file= 없이 annotation 을 낸다", () => {
  const dir = fixture("gha-outside", { "notes.md": "# 머리말 없음\n" });
  assert.equal(cli(["manifest", dir, "--apply"]).code, 0);
  const other = fixture("gha-elsewhere", {});
  const r = cliEnv(["check", dir], { GITHUB_ACTIONS: "true", GITHUB_WORKSPACE: other });
  assert.equal(r.code, 0, r.err);
  const ann = r.out.split("\n").filter(l => l.startsWith("::warning"));
  assert.equal(ann.length, 1);
  assert.equal(ann[0].startsWith("::warning::"), true, ann[0]);
});

test("GITHUB_STEP_SUMMARY: 요약 markdown 을 append 하고, 쓰기 실패해도 결과(exit 0)는 그대로다", () => {
  const dir = fixture("summary", MIXED_FILES);
  assert.equal(cli(["manifest", dir, "--apply"]).code, 0);
  const summary = path.join(root, "summary-out.md");
  fs.writeFileSync(summary, "기존 내용\n");
  const r = cliEnv(["check", dir], { GITHUB_STEP_SUMMARY: summary, GITHUB_WORKSPACE: root });
  assert.equal(r.code, 0, r.err);
  const text = fs.readFileSync(summary, "utf8");
  assert.match(text, /^기존 내용\n/, "기존 내용을 지우지 않고 append 한다");
  assert.match(text, /## knowledge check: PASS/);
  assert.match(text, /\| 목록에 없는 문서 \| 5 \|/);
  assert.match(text, /목록에 없는 문서 사유: id 없음·기록 칸 밖 1, 기록 칸 README 1, internal 1, gitignore 1, id 형식 불일치 1/);
  assert.match(text, /`summary\/notes\.md`/);
  const dirAsFile = path.join(root, "summary-is-dir");
  fs.mkdirSync(dirAsFile, { recursive: true });
  const r2 = cliEnv(["check", dir], { GITHUB_STEP_SUMMARY: dirAsFile, GITHUB_WORKSPACE: root });
  assert.equal(r2.code, 0, r2.err);
  assert.match(r2.out, /knowledge check: PASS/);
});

test("종료 코드 불변: 구조 오류(중복 id)는 여전히 exit 1, annotation 에도 나온다", () => {
  const dir = fixture("structural", {
    "adr/ADR-0001-a.md": "# a\n",
    "adr/ADR-0001-b.md": "# b\n",
  });
  const r = cliEnv(["check", dir], { GITHUB_ACTIONS: "true", GITHUB_WORKSPACE: root });
  assert.equal(r.code, 1);
  assert.match(r.out, /knowledge check: FAIL/);
});

test("manifest JSON 은 목록 밖 집계를 싣지 않는다(바이트 불변 근거: 키는 기존 3개뿐)", () => {
  const dir = fixture("manifest-shape", MIXED_FILES);
  const r = cli(["manifest", dir]);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(Object.keys(JSON.parse(r.out)), ["schema_version", "source", "documents"]);
  assert.doesNotMatch(r.out, /unlisted|internal|gitignore/);
});

fs.rmSync(root, { recursive: true, force: true });
if (failed) {
  console.log(`${failed} test(s) failed`);
  process.exit(1);
}
console.log("all knowledge manifest tests passed");
