#!/usr/bin/env node
// RPL-357 2단계: 지식 판정 코어(knowledge-core.mjs) 단위 테스트.
// 파일시스템·git 없이 가짜 파일 원천(source)으로 목록·판정·스냅샷 상태를 검증한다.
// 검증 항목: buildManifestFromSource, judge, judgeSnapshot 상태(manifest_missing·drift·structure_error·doc_missing·ok),
// isIgnored 예외 전파(서버 fail-closed), 경고 보고 경로, 코어 파일이 파일시스템·프로세스를 import 하지 않는지.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { MANIFEST_FILE, buildManifestFromSource, judge, judgeSnapshot, serializeManifest } from "./lib/knowledge-core.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
let failed = 0;
const test = (name, fn) => {
  try {
    fn();
    console.log(`PASS ${name}`);
  } catch (e) {
    failed += 1;
    console.log(`FAIL ${name}\n${e.stack}`);
  }
};

// files: { "<rel>": "<text>" }. isIgnored 는 ignored 목록 또는 throwFn 으로 동작을 정한다.
function fakeSource(files, { ignored = [], isIgnored = null } = {}) {
  return {
    listMarkdown: () => Object.keys(files).filter(f => f.endsWith(".md")).sort(),
    readFile(rel) {
      if (!(rel in files)) throw new Error(`ENOENT: ${rel}`);
      return files[rel];
    },
    exists: rel => rel in files,
    isIgnored: isIgnored ?? ((rel, report) => ignored.includes(rel)),
  };
}

const ADR1 = "---\nid: ADR-0001\nstatus: accepted\n---\n# 첫 결정\n";
const ADR2 = "---\nid: ADR-0002\nstatus: accepted\nsupersedes: [ADR-0001]\n---\n# 두번째 결정\n";
const SPEC = "---\nid: spec.auth\ntype: spec\nstatus: accepted\n---\n# 인증 spec\n";
const DRAFT = "---\nid: DEC-0009\nstatus: draft\n---\n# 초안\n";

test("buildManifestFromSource: 대체 관계와 목록 계산", () => {
  const src = fakeSource({ "adr/ADR-0001.md": ADR1, "adr/ADR-0002.md": ADR2, "specs/auth.md": SPEC });
  const built = buildManifestFromSource(src);
  assert.deepEqual(built.errors, []);
  assert.equal(built.manifest.documents.length, 3);
  const a1 = built.manifest.documents.find(d => d.id === "ADR-0001");
  assert.deepEqual(a1.superseded_by, ["ADR-0002"]);
  assert.equal(built.coverage.listed, 3);
  assert.equal(built.coverage.from_frontmatter, 3);
});

test("buildManifestFromSource: 무시 대상은 unlisted(ignored)로 빠지고 coverage 에 센다", () => {
  const src = fakeSource({ "adr/ADR-0001.md": ADR1, "private/x.md": SPEC }, { ignored: ["private/x.md"] });
  const built = buildManifestFromSource(src);
  assert.deepEqual(built.manifest.documents.map(d => d.id), ["ADR-0001"]);
  assert.deepEqual(built.unlisted, [{ path: "private/x.md", reason: "ignored" }]);
  assert.equal(built.coverage.ignored, 1);
});

test("buildManifestFromSource: 원천의 경고 보고 함수가 경고 목록에 같은 순서로 들어간다", () => {
  const src = fakeSource({ "adr/ADR-0001.md": ADR1 }, {
    isIgnored: (rel, report) => {
      report(null, "gitignore 확인 건너뜀(테스트)");
      return false;
    },
  });
  const built = buildManifestFromSource(src);
  assert.deepEqual(built.warnings, ["gitignore 확인 건너뜀(테스트)"]);
  assert.deepEqual(built.warnItems, [{ path: null, message: "gitignore 확인 건너뜀(테스트)" }]);
});

test("isIgnored 예외는 가리지 않고 그대로 전파된다(서버 fail-closed 용)", () => {
  const src = fakeSource({ "adr/ADR-0001.md": ADR1, [MANIFEST_FILE]: "{}\n" }, {
    isIgnored: () => {
      throw new Error("gitignore 해석 실패(테스트)");
    },
  });
  assert.throws(() => buildManifestFromSource(src), /gitignore 해석 실패\(테스트\)/);
  assert.throws(() => judgeSnapshot({ repoId: "r", ref: "origin/main", source: src, opts: { types: ["adr"] }, keys: [] }), /gitignore 해석 실패/);
});

test("judge: 상태별 판정 규칙(effective·draft·superseded·partial)", () => {
  const byId = new Map();
  const mk = (id, extra) => {
    const d = { id, status: "accepted", superseded_by: [], supersedes: [], ...extra };
    byId.set(id, d);
    return d;
  };
  const eff = mk("E-1");
  assert.equal(judge(eff, byId, new Set()).eligibility, "effective");
  assert.equal(judge(mk("D-1", { status: "draft" }), byId, new Set()).eligibility, "draft");
  assert.equal(judge(mk("S-1", { status: "superseded" }), byId, new Set()).eligibility, "excluded");
  const partial = mk("P-1", { superseded_by: ["P-2"], superseded_scope: ["auth"], remaining_valid_scope: ["billing"] });
  mk("P-2", { supersedes: ["P-1"], supersedes_notes: { "P-1": "partial: auth" } });
  const j = judge(partial, byId, new Set());
  assert.equal(j.eligibility, "partial");
  assert.deepEqual(j.effective_scope, ["billing"]);
  assert.equal(judge(mk("C-1", { status: "accepted" }), byId, new Set(["C-1"])).reason, "cycle");
});

// ADR-0009 개정(2026-12-08, RPL-357): 대체자 2건 이상일 때의 판정. 대체자별 partial 노트와 남은 범위로 가른다.
function multiSupersederFixture({ remaining, notesFor = ["A-1", "B-1"] }) {
  const byId = new Map();
  const old = { id: "M-1", status: "accepted", supersedes: [], superseded_by: ["A-1", "B-1"], superseded_scope: ["auth", "billing"] };
  if (remaining !== undefined) old.remaining_valid_scope = remaining;
  byId.set("M-1", old);
  for (const sid of ["A-1", "B-1"]) {
    const supersedes_notes = notesFor.includes(sid) ? { "M-1": `partial: ${sid === "A-1" ? "auth" : "billing"}` } : undefined;
    byId.set(sid, { id: sid, status: "accepted", supersedes: ["M-1"], superseded_by: [], ...(supersedes_notes ? { supersedes_notes } : {}) });
  }
  return { doc: old, byId };
}

test("judge: 다중 대체·전부 partial·남은 범위 있음 → partial(대체자별 노트를 evidence 에 싣는다)", () => {
  const { doc, byId } = multiSupersederFixture({ remaining: ["reporting"] });
  const j = judge(doc, byId, new Set());
  assert.equal(j.eligibility, "partial");
  assert.equal(j.reason, null);
  assert.deepEqual(j.effective_scope, ["reporting"]);
  assert.equal(j.evidence.partial_notes.length, 2);
  assert.deepEqual(j.evidence.partial_notes.map(n => n.superseder), ["A-1", "B-1"]);
  assert.match(j.evidence.partial_notes[0].note, /^partial/);
});

test("judge: 다중 대체·일부만 partial → uncertain(multiple_superseders)", () => {
  const { doc, byId } = multiSupersederFixture({ remaining: ["reporting"], notesFor: ["A-1"] });
  const j = judge(doc, byId, new Set());
  assert.equal(j.eligibility, "uncertain");
  assert.equal(j.reason, "multiple_superseders");
});

test("judge: 다중 대체·전부 partial·남은 범위 비어 있음 → uncertain(scope_field_conflict)", () => {
  const empty = multiSupersederFixture({ remaining: [] });
  assert.equal(judge(empty.doc, empty.byId, new Set()).reason, "scope_field_conflict");
  const absent = multiSupersederFixture({});
  const j = judge(absent.doc, absent.byId, new Set());
  assert.equal(j.eligibility, "uncertain");
  assert.equal(j.reason, "scope_field_conflict");
});

test("judgeSnapshot: 목록 파일 없음 → manifest_missing, judged 없음", () => {
  const src = fakeSource({ "adr/ADR-0001.md": ADR1 });
  const snap = judgeSnapshot({ repoId: "r1", ref: "origin/main", source: src, opts: { types: ["adr"] }, keys: [] });
  assert.equal(snap.state, "manifest_missing");
  assert.equal(snap.judged, null);
  assert.deepEqual(snap.warnings, [{ code: "manifest_missing", message: `${MANIFEST_FILE} 없음 (origin/main)` }]);
});

test("judgeSnapshot: 커밋된 목록이 원본과 다르면 drift", () => {
  const src = fakeSource({ "adr/ADR-0001.md": ADR1, [MANIFEST_FILE]: "{}\n" });
  const snap = judgeSnapshot({ repoId: "r1", ref: "origin/main", source: src, opts: { types: ["adr"] }, keys: [] });
  assert.equal(snap.state, "drift");
  assert.equal(snap.judged, null);
  assert.equal(snap.warnings.at(-1).code, "drift");
});

test("judgeSnapshot: 중복 id 는 structure_error", () => {
  const dup = "---\nid: ADR-0001\nstatus: accepted\n---\n# 중복\n";
  const src = fakeSource({ "adr/ADR-0001.md": ADR1, "adr/ADR-0009.md": dup, [MANIFEST_FILE]: "{}\n" });
  const snap = judgeSnapshot({ repoId: "r1", ref: "origin/main", source: src, opts: { types: ["adr"] }, keys: [] });
  assert.equal(snap.state, "structure_error");
  assert.match(snap.warnings.at(-1).message, /^manifest 구조 오류 1건 \(제외\): duplicate id "ADR-0001"/);
});

test("judgeSnapshot: 목록과 원본이 같으면 ok, 제목을 읽어 판정 결과에 싣는다", () => {
  const files = { "adr/ADR-0001.md": ADR1, "adr/ADR-0002.md": ADR2 };
  const built = buildManifestFromSource(fakeSource(files));
  const src = fakeSource({ ...files, [MANIFEST_FILE]: serializeManifest(built.manifest) });
  const snap = judgeSnapshot({ repoId: "r1", ref: "origin/main", source: src, opts: { types: ["adr"], includeDraft: false, noPartial: false }, keys: [] });
  assert.equal(snap.state, "ok");
  assert.deepEqual(snap.warnings, []);
  const ids = snap.judged.results.map(r => r.id);
  assert.deepEqual(ids, ["ADR-0002"]);
  assert.equal(snap.judged.results[0].title, "두번째 결정");
  assert.equal(snap.judged.excluded[0].id, "ADR-0001");
});

test("judgeSnapshot: 목록에 있는 문서 파일이 없으면 doc_missing 경고 후 그 문서만 뺀다", () => {
  const files = { "adr/ADR-0001.md": ADR1, "specs/draft.md": DRAFT };
  const built = buildManifestFromSource(fakeSource(files));
  // 목록(listMarkdown)에는 남기고 존재 확인(exists)만 실패시킨다: 목록과 파일 존재 확인이 어긋나는 경우를 재현한다.
  const base = fakeSource({ ...files, [MANIFEST_FILE]: serializeManifest(built.manifest) });
  const src = { ...base, exists: rel => rel !== "specs/draft.md" && base.exists(rel) };
  const snap = judgeSnapshot({ repoId: "r1", ref: "origin/main", source: src, opts: { types: ["adr", "decision"] }, keys: [] });
  assert.equal(snap.state, "ok");
  assert.deepEqual(snap.warnings.map(w => w.code), ["doc_missing"]);
  assert.match(snap.warnings[0].message, /DEC-0009: specs\/draft\.md 파일 없음 \(제외\)/);
  assert.deepEqual(snap.judged.results.map(r => r.id), ["ADR-0001"]);
});

test("코어 파일은 파일시스템·프로세스·경로 모듈을 import 하지 않는다", () => {
  const text = fs.readFileSync(path.join(here, "lib", "knowledge-core.mjs"), "utf8");
  const imports = text.split("\n").filter(l => /^\s*import\s/.test(l) || /require\(/.test(l));
  assert.deepEqual(imports, []);
});

if (failed) {
  console.log(`${failed} knowledge core test(s) failed`);
  process.exit(1);
}
console.log("all knowledge core tests passed");
