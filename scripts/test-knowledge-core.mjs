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
// 네임스페이스 import: 구현 전에는 readHeadings가 없어도 모듈 로드가 깨지지 않고 해당 케이스만 FAIL로 보인다(RPL-418).
import * as core from "./lib/knowledge-core.mjs";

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

// ---------- RPL-418: 관계 값 [[ID]] 정규화 · 단어 경계 · 소제목 매칭 ----------
const ADR2_WIKI = "---\nid: ADR-0002\nstatus: accepted\nsupersedes:\n  - \"[[ADR-0001]]\"\n---\n# 두번째 결정\n";
const ADR3_WIKI_PARTIAL = "---\nid: ADR-0003\nstatus: accepted\nsupersedes:\n  - [[ADR-0001]] (partial: 일부)\n---\n# 세번째 결정\n";

test("RPL-418 관계 값: [[ID]]·\"[[ID]]\"·[[ID]] (부가 설명)을 같은 ID로 정규화한다", () => {
  const built = buildManifestFromSource(fakeSource({ "adr/ADR-0001.md": ADR1, "adr/ADR-0002.md": ADR2_WIKI, "adr/ADR-0003.md": ADR3_WIKI_PARTIAL }));
  assert.deepEqual(built.errors, []);
  assert.deepEqual(built.warnings, []);
  const a1 = built.manifest.documents.find(d => d.id === "ADR-0001");
  assert.deepEqual(a1.superseded_by, ["ADR-0002", "ADR-0003"]);
  const a3 = built.manifest.documents.find(d => d.id === "ADR-0003");
  assert.deepEqual(a3.supersedes, ["ADR-0001"]);
  assert.deepEqual(a3.supersedes_notes, { "ADR-0001": "partial: 일부" });
});

test("RPL-418 관계 값: 지원하지 않는 Obsidian 문법·형식 오류는 경고로 남기고 관계에서 뺀다", () => {
  const bad = "---\nid: ADR-0002\nstatus: accepted\nsupersedes:\n  - [[ADR-0001|옛 제목]]\n  - [ADR-0001]\n---\n# 두번째 결정\n";
  const built = buildManifestFromSource(fakeSource({ "adr/ADR-0001.md": ADR1, "adr/ADR-0002.md": bad }));
  assert.deepEqual(built.errors, []);
  assert.equal(built.warnings.length, 2);
  assert.ok(built.warnings.every(w => /supersedes 값/.test(w)));
  assert.match(built.warnings[0], /\[\[ADR-0001\|옛 제목\]\]/);
  assert.match(built.warnings[1], /"\[ADR-0001\]"/);
  assert.deepEqual(built.manifest.documents.find(d => d.id === "ADR-0002").supersedes, []);
});

test("RPL-418 관계 값: [[없는ID]]는 기존 'not in the manifest' 오류를 그대로 낸다", () => {
  const dangling = "---\nid: ADR-0002\nstatus: accepted\nsupersedes:\n  - \"[[ADR-9999]]\"\n---\n# 두번째 결정\n";
  const built = buildManifestFromSource(fakeSource({ "adr/ADR-0001.md": ADR1, "adr/ADR-0002.md": dangling }));
  assert.ok(built.errors.some(e => /supersedes "ADR-9999" which is not in the manifest/.test(e)), JSON.stringify(built.errors));
});

test("RPL-418 단어 경계: auth는 Authority에 일치하지 않고, resolve는 resolver(굴절형)에 일치한다", () => {
  const files = {
    // Authority 는 소제목에만 둔다(RPL-418 결정①: 제목·범위는 부분 일치라 제목에 두면 일치한다).
    "adr/ADR-0001.md": "---\nid: ADR-0001\nstatus: accepted\n---\n# 다른 제목\n\n## Authority model\n",
    "adr/ADR-0002.md": "---\nid: ADR-0002\nstatus: accepted\n---\n# Resolver design\n",
    "specs/auth.md": SPEC,
  };
  const built = buildManifestFromSource(fakeSource(files));
  const src = fakeSource({ ...files, [MANIFEST_FILE]: serializeManifest(built.manifest) });
  const opts = { types: ["adr", "spec"], includeDraft: false, noPartial: false };
  const auth = judgeSnapshot({ repoId: "r1", ref: "origin/main", source: src, opts, keys: ["auth"] });
  assert.deepEqual(auth.judged.results.map(r => r.id), ["spec.auth"]);
  const resolve = judgeSnapshot({ repoId: "r1", ref: "origin/main", source: src, opts, keys: ["resolve"] });
  assert.deepEqual(resolve.judged.results.map(r => r.id), ["ADR-0002"]);
  assert.deepEqual(resolve.judged.results[0].matched, ["resolve"]);
});

test("RPL-418 단어 경계(회귀 가드): 한국어 키워드는 부분 일치, ADR ID는 0013 형태로도 일치한다", () => {
  const files = { "specs/auth.md": SPEC, "adr/ADR-0013.md": "---\nid: ADR-0013\nstatus: accepted\n---\n# 인증 경계 결정\n" };
  const built = buildManifestFromSource(fakeSource(files));
  const src = fakeSource({ ...files, [MANIFEST_FILE]: serializeManifest(built.manifest) });
  const opts = { types: ["adr", "spec"], includeDraft: false, noPartial: false };
  const ko = judgeSnapshot({ repoId: "r1", ref: "origin/main", source: src, opts, keys: ["인증"] });
  assert.deepEqual(ko.judged.results.map(r => r.id).sort(), ["ADR-0013", "spec.auth"]);
  const num = judgeSnapshot({ repoId: "r1", ref: "origin/main", source: src, opts, keys: ["0013"] });
  assert.deepEqual(num.judged.results.map(r => r.id), ["ADR-0013"]);
});

test("RPL-418 소제목 매칭: 본문 H1~H3 소제목으로 찾고 응답에는 싣지 않는다", () => {
  const files = {
    "adr/ADR-0001.md": "---\nid: ADR-0001\nstatus: accepted\n---\n# 첫 결정\n\n## 보존 기간 정책\n\n본문.\n",
    "adr/ADR-0002.md": "---\nid: ADR-0002\nstatus: accepted\n---\n# 두번째\n\n본문만 있다.\n",
  };
  const built = buildManifestFromSource(fakeSource(files));
  const src = fakeSource({ ...files, [MANIFEST_FILE]: serializeManifest(built.manifest) });
  const opts = { types: ["adr"], includeDraft: false, noPartial: false };
  const snap = judgeSnapshot({ repoId: "r1", ref: "origin/main", source: src, opts, keys: ["보존"] });
  assert.deepEqual(snap.judged.results.map(r => r.id), ["ADR-0001"]);
  assert.deepEqual(snap.judged.results[0].matched, ["보존"]);
  assert.equal("headings" in snap.judged.results[0], false);
});

test("RPL-418 소제목 매칭: 코드 펜스 안의 # 줄은 무시하고 H4 이하는 읽지 않는다", () => {
  const text = "---\nid: X\n---\n# 제목\n\n```md\n# 펜스 안 제목\n## 펜스 안 소제목\n```\n\n## 실제 소제목\n\n#### 네 번째 단계\n";
  assert.deepEqual(core.readHeadings(text), ["제목", "실제 소제목"]);
  const files = { "adr/ADR-0001.md": "---\nid: ADR-0001\nstatus: accepted\n---\n# 첫 결정\n\n```\n# 펜스안제목\n```\n" };
  const built = buildManifestFromSource(fakeSource(files));
  const src = fakeSource({ ...files, [MANIFEST_FILE]: serializeManifest(built.manifest) });
  const opts = { types: ["adr"], includeDraft: false, noPartial: false };
  const snap = judgeSnapshot({ repoId: "r1", ref: "origin/main", source: src, opts, keys: ["펜스안제목"] });
  assert.deepEqual(snap.judged.results, []);
});

// ---------- RPL-418 Owner 결정 반영(2026-12-08): 단어 경계는 소제목에만, 해석 불가 superseded_by는 uncertain ----------
test("RPL-418 결정①: 범위 항목의 'auth'는 부분 일치로 잡는다(V0 회귀 방지, ADR-0015형)", () => {
  const files = { "adr/ADR-0015.md": "---\nid: ADR-0015\nstatus: accepted\nremaining_valid_scope:\n  - \"trusted authentication context 경계\"\n---\n# 공통 통신 기준\n" };
  const built = buildManifestFromSource(fakeSource(files));
  const src = fakeSource({ ...files, [MANIFEST_FILE]: serializeManifest(built.manifest) });
  const snap = judgeSnapshot({ repoId: "r1", ref: "origin/main", source: src, opts: { types: ["adr"], includeDraft: false, noPartial: false }, keys: ["auth"] });
  assert.deepEqual(snap.judged.results.map(r => r.id), ["ADR-0015"]);
  assert.deepEqual(snap.judged.results[0].matched, ["auth"]);
});

test("RPL-418 결정①: 제목의 'Authority'는 부분 일치로 잡는다(V0 그대로)", () => {
  const files = { "adr/ADR-0001.md": "---\nid: ADR-0001\nstatus: accepted\n---\n# Authority model\n" };
  const built = buildManifestFromSource(fakeSource(files));
  const src = fakeSource({ ...files, [MANIFEST_FILE]: serializeManifest(built.manifest) });
  const snap = judgeSnapshot({ repoId: "r1", ref: "origin/main", source: src, opts: { types: ["adr"], includeDraft: false, noPartial: false }, keys: ["auth"] });
  assert.deepEqual(snap.judged.results.map(r => r.id), ["ADR-0001"]);
});

test("RPL-418 결정①(회귀 가드): 소제목 'Authority'에는 'auth'가 일치하지 않는다", () => {
  const files = { "adr/ADR-0001.md": "---\nid: ADR-0001\nstatus: accepted\n---\n# 다른 제목\n\n## Authority Model\n" };
  const built = buildManifestFromSource(fakeSource(files));
  const src = fakeSource({ ...files, [MANIFEST_FILE]: serializeManifest(built.manifest) });
  const snap = judgeSnapshot({ repoId: "r1", ref: "origin/main", source: src, opts: { types: ["adr"], includeDraft: false, noPartial: false }, keys: ["auth"] });
  assert.deepEqual(snap.judged.results, []);
});

test("RPL-418 결정②: 해석 불가 superseded_by가 있으면 uncertain(unparsed_relation), 경고는 유지", () => {
  const x = "---\nid: ADR-0002\nstatus: accepted\nsuperseded_by:\n  - \"[[ADR-0003|옛]]\"\n---\n# 두번째 결정\n";
  const built = buildManifestFromSource(fakeSource({ "adr/ADR-0001.md": ADR1, "adr/ADR-0002.md": x }));
  assert.equal(built.warnings.length, 1);
  const files = { "adr/ADR-0001.md": ADR1, "adr/ADR-0002.md": x };
  const src = fakeSource({ ...files, [MANIFEST_FILE]: serializeManifest(built.manifest) });
  const snap = judgeSnapshot({ repoId: "r1", ref: "origin/main", source: src, opts: { types: ["adr"], includeDraft: false, noPartial: false }, keys: [] });
  const r2 = snap.judged.results.find(r => r.id === "ADR-0002");
  assert.equal(r2.eligibility, "uncertain");
  assert.equal(r2.reason, "unparsed_relation");
  assert.deepEqual(snap.warnings.map(w => w.code), ["manifest_warning"]);
});

test("RPL-418 결정②: supersedes 쪽 해석 실패는 대체당한 문서를 바꾸지 않고 경고만 남긴다(대상을 특정할 수 없음)", () => {
  const b = "---\nid: ADR-0002\nstatus: accepted\nsupersedes:\n  - \"[[ADR-0001|옛]]\"\n---\n# 두번째 결정\n";
  const built = buildManifestFromSource(fakeSource({ "adr/ADR-0001.md": ADR1, "adr/ADR-0002.md": b }));
  assert.equal(built.warnings.length, 1);
  const files = { "adr/ADR-0001.md": ADR1, "adr/ADR-0002.md": b };
  const src = fakeSource({ ...files, [MANIFEST_FILE]: serializeManifest(built.manifest) });
  const snap = judgeSnapshot({ repoId: "r1", ref: "origin/main", source: src, opts: { types: ["adr"], includeDraft: false, noPartial: false }, keys: [] });
  assert.equal(snap.judged.results.find(r => r.id === "ADR-0001").eligibility, "effective");
});

// ---------- RPL-418 MINOR-2: 한 줄 관계 표기 작성 규칙을 고정한다(파서 동작은 바꾸지 않는다) ----------
test("RPL-418 작성 규칙: 한 줄 superseded_by \"[[ID]]\"(따옴표)는 같은 ID로 정규화된다", () => {
  const a2 = "---\nid: ADR-0002\nstatus: accepted\nsuperseded_by: \"[[ADR-0003]]\"\n---\n# 두번째 결정\n";
  const a3 = "---\nid: ADR-0003\nstatus: accepted\nsupersedes:\n  - ADR-0002\n---\n# 세번째 결정\n";
  const built = buildManifestFromSource(fakeSource({ "adr/ADR-0002.md": a2, "adr/ADR-0003.md": a3 }));
  assert.deepEqual(built.errors, []);
  assert.deepEqual(built.warnings, []);
  assert.deepEqual(built.manifest.documents.find(d => d.id === "ADR-0002").superseded_by, ["ADR-0003"]);
});

test("RPL-418 작성 규칙: 따옴표 없는 한 줄 superseded_by [[ID]]는 경고 + 해석 실패(uncertain, unparsed_relation)", () => {
  const a2 = "---\nid: ADR-0002\nstatus: accepted\nsuperseded_by: [[ADR-0003]]\n---\n# 두번째 결정\n";
  const built = buildManifestFromSource(fakeSource({ "adr/ADR-0002.md": a2 }));
  assert.equal(built.warnings.length, 1);
  assert.match(built.warnings[0], /superseded_by 값 "\[ADR-0003\]"/);
  const files = { "adr/ADR-0002.md": a2 };
  const src = fakeSource({ ...files, [MANIFEST_FILE]: serializeManifest(built.manifest) });
  const snap = judgeSnapshot({ repoId: "r1", ref: "origin/main", source: src, opts: { types: ["adr"], includeDraft: false, noPartial: false }, keys: [] });
  const r2 = snap.judged.results.find(r => r.id === "ADR-0002");
  assert.equal(r2.eligibility, "uncertain");
  assert.equal(r2.reason, "unparsed_relation");
});

// ---------- RPL-683: 결정 기록 파일의 결정 하나하나 ----------
const dec = (id, status, body = "") => `## ${id} — ${id} 공통어 제목\n\n${status}\n**Owner:** architecture\n\n### Decision\n\n본문 ${id}\n${body}\n---\n\n`;
const st = v => `**Status:** ${v}`;
const LOG = "docs/decisions/decision-log.md";
const logFile = (sections, status = "draft") => `---\ntitle: Decision Log\nstatus: ${status}\n---\n\n# Decision Log\n\n## 1. 목적\n\n${sections}`;
const LOG_OPTS = { types: ["spec", "adr", "decision"], includeDraft: false, noPartial: false };
function snapOf(files, keys = ["공통어"], opts = {}) {
  const manifest = serializeManifest(buildManifestFromSource(fakeSource(files)).manifest);
  return judgeSnapshot({ repoId: "r1", ref: "origin/main", source: fakeSource({ ...files, [MANIFEST_FILE]: manifest }), opts: { ...LOG_OPTS, ...opts }, keys });
}
// 결정 id → "판정/사유"
function verdicts(sections, { keys, opts, status, files = {} } = {}) {
  const d = snapOf({ [LOG]: logFile(sections, status), ...files }, keys, opts).judged.decisions ?? { results: [], excluded: [] };
  return Object.fromEntries([...d.results.map(r => [r.id, `${r.eligibility}/${r.reason ?? ""}`]), ...d.excluded.map(r => [r.id, `excluded/${r.reason}`])]);
}

test("RPL-683: 초안 파일 안의 승인된 결정만 effective 로 나오고 파일 자체의 판정은 그대로다", () => {
  const files = { [LOG]: logFile(dec("DEC-016", st("accepted")) + dec("DEC-017", st("accepted_with_constraints")) + dec("DEC-128", st("proposed"))) };
  const snap = snapOf(files, ["공통어", "decision-log"]);
  assert.deepEqual(snap.judged.results, []);
  assert.deepEqual(snap.judged.excluded.map(e => [e.id, e.reason]), [["decision-log", "draft_hidden"]]);
  const { results, excluded } = snap.judged.decisions;
  assert.deepEqual(results[0], { repo: "r1", id: "DEC-016", path: LOG, type: "decision", title: "DEC-016 — DEC-016 공통어 제목", status: "accepted", eligibility: "effective", effective_scope: null, superseded_by: [], matched: ["공통어"] });
  assert.deepEqual([results[1].id, results[1].status, results[1].status_raw, results[1].eligibility], ["DEC-017", "accepted", "accepted_with_constraints", "effective"]);
  assert.deepEqual(excluded.map(e => [e.id, e.reason, e.status_raw]), [["DEC-128", "decision_not_accepted", "proposed"]]);
});

test("RPL-683: 검색어가 없거나 결정이 맞지 않거나 유형이 다르면 decisions 를 만들지 않는다", () => {
  const files = { [LOG]: logFile(dec("DEC-016", st("accepted"))), "adr/ADR-0001.md": ADR1 };
  for (const [keys, opts] of [[[], {}], [["없는말"], {}], [["decision-log"], {}], [["공통어"], { types: ["adr"] }]]) assert.ok(!("decisions" in snapOf(files, keys, opts).judged), JSON.stringify([keys, opts]));
});

test("RPL-683: 상태 값별 판정", () => {
  const cases = {
    "accepted": "effective/", "accepted_with_constraints": "effective/",
    "accepted (잠정)": "uncertain/decision_status_note", "accepted_with_constraints (구현 전)": "uncertain/decision_status_note", "accepted / EFFECTIVE": "uncertain/decision_status_note", "accepted.": "uncertain/decision_status_note", "Accepted": "uncertain/decision_status_note",
    "proposed (승인 전)": "uncertain/unmapped_status", "strategy direction": "uncertain/unmapped_status", "active": "uncertain/unmapped_status",
    "proposed": "excluded/decision_not_accepted", "candidate": "excluded/decision_not_accepted", "deferred": "excluded/decision_not_accepted", "experiment": "excluded/decision_not_accepted", "open": "excluded/decision_not_accepted", "rejected": "excluded/decision_not_accepted",
    "superseded": "excluded/superseded_status", "deprecated": "excluded/deprecated",
  };
  for (const [value, want] of Object.entries(cases)) assert.equal(verdicts(dec("DEC-1", st(value)))["DEC-1"], want, value);
  for (const value of ["proposed", "deferred", "experiment", "open"]) assert.equal(verdicts(dec("DEC-1", st(value)), { opts: { includeDraft: true } })["DEC-1"], "draft/decision_not_accepted", value);
  assert.equal(verdicts(dec("DEC-1", st("rejected")), { opts: { includeDraft: true } })["DEC-1"], "excluded/decision_not_accepted");
});

test("RPL-683: 상태 줄을 하나로 읽지 못하면 uncertain 이다", () => {
  const unreadable = "uncertain/decision_status_unreadable";
  const cases = {
    없음: "",
    둘: `${st("accepted")}\n${st("accepted")}`,
    "문장형(DEC-219)": "- 상태: 발효 방향 승인. `main` 병합부터 적용한다.",
    "문장형(DEC-233)": "- 상태: 방향 승인. 계약은 발효 전 draft이며 이 병합만으로 발효되지 않는다.",
    "강조 없음": "Status: accepted",
    "목록": "- **Status:** accepted",
    "문장형과 함께": `${st("accepted")}\n- 상태: 발효 전`,
    "펜스 안": "```text\n**Status:** accepted\n```",
    "주석 안": "<!--\n**Status:** accepted\n-->",
    "H3 뒤": `### 상태\n\n${st("accepted")}`,
    "빈 값": "**Status:**",
  };
  for (const [name, line] of Object.entries(cases)) assert.equal(verdicts(dec("DEC-1", line))["DEC-1"], unreadable, name);
});

test("RPL-683: 같은 id 가 둘 이상이거나 문서 id 와 겹치면 uncertain 이고 항목은 하나다", () => {
  const two = snapOf({ [LOG]: logFile(dec("DEC-1", st("accepted")) + dec("DEC-1", st("accepted"))) }).judged.decisions;
  assert.deepEqual(two.results.map(r => [r.id, r.eligibility, r.reason]), [["DEC-1", "uncertain", "duplicate_decision_id"]]);
  assert.equal(verdicts(dec("DEC-1", st("accepted")) + "## DEC-1: 다른 표기\n\n본문\n")["DEC-1"], "uncertain/duplicate_decision_id");
  assert.equal(verdicts(dec("DEC-1", st("accepted")) + "## **DEC-1** — 굵은 제목\n\n본문\n")["DEC-1"], "uncertain/duplicate_decision_id");
  assert.equal(verdicts(dec("DEC-0009", st("accepted")), { files: { "docs/decisions/DEC-0009.md": DRAFT } })["DEC-0009"], "uncertain/duplicate_decision_id");
});

test("RPL-683: 구조화된 대체 필드는 어느 쪽에 적어도, 펜스 안이어도 uncertain 이다", () => {
  const relation = "uncertain/decision_relation";
  const pair = (one, two) => { const v = verdicts(dec("DEC-1", st("accepted"), one) + dec("DEC-2", st("accepted"), two)); return [v["DEC-1"], v["DEC-2"]]; };
  const none = "supersedes: []\nsuperseded_by: none\n";
  assert.deepEqual(pair(none, none), ["effective/", "effective/"]);
  assert.deepEqual(pair("superseded_by:\n\n---\n", "supersedes: 없음 (DEC-1을 대체하지 않는다)\n"), ["effective/", "effective/"]);
  for (const one of ["superseded_by: DEC-9", "superseded_by: [DEC-2 (일부)]", "```text\npartial_superseded_by:\n  - DEC-2\n```", "superseded_by:\n\n- 새 정책 문서", "**Superseded by:** ADR-0001", "superseded-by: DEC-9", "partially_superseded_by: DEC-9", "superseded_by:\nDEC-9", "superseded_by:\n  DEC-9: 일부 범위", "superseded_by:\n\nDEC-9"]) assert.equal(pair(`${one}\n`, "")[0], relation, one);
  for (const two of ["supersedes: [DEC-1]", "```yaml\npartial_supersedes:\n  - DEC-7\n  - DEC-1 (일부)\n```", "partial_supersedes: DEC-7의 범위와\n이어진 줄의 DEC-1 범위", "- supersedes: DEC-1", "partially-supersedes:\n  DEC-1"]) assert.deepEqual(pair("", `${two}\n`), [relation, "effective/"], two);
  // id 앞부분만 같은 결정은 걸리지 않는다.
  assert.deepEqual(pair("", "supersedes: [DEC-10]\n"), ["effective/", "effective/"]);
  const listed = snapOf({ [LOG]: logFile(dec("DEC-1", st("accepted")) + dec("DEC-2", st("accepted"), "supersedes: [DEC-1]\n")) }).judged.decisions;
  assert.deepEqual(listed.results[0].superseded_by, ["DEC-2"]);
});

test("RPL-683: 다른 결정의 상태 줄이 대체한다고 적으면 uncertain, 대체하지 않는다고 적으면 그대로다", () => {
  const v = status => verdicts(dec("DEC-1", st("accepted")) + dec("DEC-2", st(status)))["DEC-1"];
  assert.equal(v("accepted. DEC-1을 부분 대체한다"), "uncertain/decision_relation");
  assert.equal(v("accepted. DEC-1을 대체하지 않는다"), "effective/");
});

test("RPL-683: 다른 상태 칸이 승인과 어긋나면 uncertain 이다", () => {
  const v = line => verdicts(dec("DEC-1", `${st("accepted")}\n${line}`))["DEC-1"];
  for (const line of ["**Document lifecycle:** candidate", "**Document lifecycle:** draft (검토 중)", "**Document review:** in_review (PR); 발효 선언이 아니다", "Document lifecycle: **candidate**", "ADR document status: in_review; 미확정", "문서 상태: 발효 전"]) assert.equal(v(line), "uncertain/decision_status_conflict", line);
  for (const line of ["**Document lifecycle:** accepted (v1.3)", "**Implementation status:** not_started", "구현 상태: 계약 문구만 개정했다.", "**Document review:** 독립 검수 NOT_RUN(계약 PR 검수 전).", "```text\n- Status: candidate\n```"]) assert.equal(v(line), "effective/", line);
});

test("RPL-683: 펜스·주석 안의 절, OPEN-, 자리표시, 다른 파일은 결정으로 보지 않는다", () => {
  const inner = dec("DEC-5", st("accepted"));
  assert.deepEqual(verdicts(`\`\`\`\`md\n\`\`\`\n${inner}\`\`\`\`\n<!--\n${inner}-->\n## OPEN-001 — 공통어\n\n${st("accepted")}\n## DEC-번호 — 공통어\n\n${st("accepted")}\n`), {});
  assert.equal(snapOf({ "docs/decisions/notes.md": logFile(inner) }).judged.decisions, undefined);
});

test("RPL-683: 닫히지 않은 펜스가 있는 절은 uncertain 이고, 그 안에 묻힌 대체 표시도 놓치지 않는다", () => {
  const v = verdicts(dec("DEC-1", st("accepted")) + dec("DEC-2", st("accepted"), "```text\n열린 펜스\n") + dec("DEC-3", st("accepted"), "supersedes: [DEC-1]\n"));
  assert.deepEqual(v, { "DEC-1": "uncertain/decision_relation", "DEC-2": "uncertain/decision_status_unreadable" });
});

test("RPL-683: 파일 자체가 폐기·대체·불확실이면 결정을 effective 로 내지 않는다", () => {
  const one = dec("DEC-1", st("accepted"));
  assert.equal(verdicts(one, { status: "deprecated" })["DEC-1"], "excluded/deprecated");
  assert.equal(verdicts(one, { status: "superseded" })["DEC-1"], "excluded/superseded_status");
  assert.equal(verdicts(one, { status: "알 수 없음" })["DEC-1"], "uncertain/unmapped_status");
  assert.equal(verdicts(one, { status: "accepted" })["DEC-1"], "effective/");
});

test("RPL-683: decisionBody 는 그 결정의 절만 원문 그대로 잘라 낸다", () => {
  const text = logFile(dec("DEC-1", st("accepted"), "```text\n## 예시 DEC-9\n```\n") + dec("DEC-2", st("accepted")));
  const body = core.decisionBody(text, "DEC-1");
  assert.ok(body.startsWith("## DEC-1 — ") && body.includes("DEC-9") && !body.includes("DEC-2"));
  assert.ok(text.includes(body));
  assert.equal(core.decisionBody(text, "DEC-9"), null);
});

test("RPL-683: 닫히지 않은 펜스·주석에 묻힌 다른 결정은 본문에 나오지 않고 앞 결정은 uncertain 이다", () => {
  // 뒤 결정의 펜스·주석이 앞 결정의 열린 것을 우연히 닫는 경우도 같다.
  for (const open of ["```text\n열린 펜스\n", "<!-- 열린 주석\n"]) for (const later of ["", "```text\n뒤 예시\n```\n-->\n"]) {
    const sections = dec("DEC-1", st("accepted"), open) + dec("DEC-2", st("accepted"), later) + dec("DEC-3", st("accepted"));
    const body = core.decisionBody(logFile(sections), "DEC-1");
    assert.ok(body.includes("본문 DEC-1") && !/DEC-[23]/.test(body), body);
    assert.equal(verdicts(sections)["DEC-1"], "uncertain/decision_status_unreadable");
  }
});

test("RPL-683: 아주 긴 한 줄도 선형 시간에 읽는다", () => {
  const gap = " ".repeat(50000);
  for (const line of [`## a${gap}b`, `${"`".repeat(50000)}x\``, "상태".repeat(25000), `상태${gap}b`, `superseded_by: ${gap}b`]) {
    const t0 = performance.now();
    core.decisionBody(`# 기록\n\n## DEC-1 — 제목\n${line}\n`, "DEC-1");
    assert.ok(performance.now() - t0 < 100, line.slice(0, 10));
  }
});

if (failed) {
  console.log(`${failed} knowledge core test(s) failed`);
  process.exit(1);
}
console.log("all knowledge core tests passed");
