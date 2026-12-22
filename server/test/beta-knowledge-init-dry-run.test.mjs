// RPL-506 A단계: knowledge_init dry-run 핸들러 테스트. 네트워크·토큰 없음, writer 호출 없음.
// 확인: (1) 성공 응답이 출력 계약에 맞고 본문이 없다 (2) 계약 음성 케이스는 거부된다 (3) 입력 거부 시 원천을 읽지 않는다
// (4) 원천 실패 시 고정 코드만 나온다 (5) fetch 호출 0 (6) 핸들러는 writer를 import 하지 않는다
// (7) app.mjs에 knowledge_init 등록이 없다 (도구 등록은 Owner 승인 후 별도 작업).
import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { runKnowledgeInitDryRun, loadInitContract, manifestFileState, outputErrors } from "../src/tools/knowledge-init.mjs";
import { schemaErrors } from "../src/tools/json-schema-lite.mjs";
import { MANIFEST_FILE, buildManifestFromSource, serializeManifest } from "../../scripts/lib/knowledge-core.mjs";

const SHA = "3f9a1c2b4d5e6f708192a3b4c5d6e7f8091a2b3c";
const ALLOWED = ["shared-ai-architecture", "docs-two"];
const README_OK = "이 레포는 docs-two의 정본 spec이다.\n\n# docs-two\n";
const fm = (id, type = "adr") => `---\nid: ${id}\ntype: ${type}\nstatus: accepted\nowner: x\nsupersedes: []\n---\n\n# ${id}\n`;

// 메모리 원천: 파일 시스템을 읽지 않는다. planInitFromSnapshot이 쓰는 종류 맵과 원천 인터페이스만 만든다.
function memorySnapshot({ dirs = [], files = {} }) {
  const kinds = { ".": "dir" };
  const put = (rel, kind) => {
    const parts = rel.split("/");
    for (let i = 1; i < parts.length; i++) kinds[parts.slice(0, i).join("/")] ??= "dir";
    kinds[rel] = kind;
  };
  for (const d of dirs) put(d, "dir");
  for (const rel of Object.keys(files)) put(rel, "file");
  const all = Object.keys(files).filter(r => r.endsWith(".md")).sort();
  const source = {
    listMarkdown: () => all.slice(),
    readFile(rel) {
      if (!(rel in files)) throw new Error(`ENOENT ${rel}`);
      return files[rel];
    },
    exists: rel => rel in files,
    isIgnored: () => false,
  };
  return { root: "/virtual/docs-two", label: "docs-two", repoName: "docs-two", kinds, source };
}

const snapshotFixture = () => memorySnapshot({
  dirs: ["docs/adr"],
  files: { "README.md": README_OK, "docs/adr/ADR-0001.md": fm("ADR-0001") },
});

function loaderFor(snapshot, counter = { n: 0 }) {
  return async repo => {
    counter.n += 1;
    assert.equal(repo, "docs-two");
    return { snapshot, source_revision: SHA, source_kind: "git" };
  };
}

test("성공: dry-run 응답은 출력 계약에 맞고 파일 본문을 담지 않는다", async () => {
  const out = await runKnowledgeInitDryRun({ repo: "docs-two" }, { allowedRepoIds: ALLOWED, loadSnapshot: loaderFor(snapshotFixture()) });
  assert.equal(out.ok, true, JSON.stringify(out));
  const res = out.response;
  assert.deepEqual(outputErrors(res), [], "출력 계약 위반");
  assert.equal(res.source_revision, SHA);
  assert.match(res.plan_hash, /^[0-9a-f]{64}$/);
  assert.equal(res.counts.create >= 1, true, "템플릿·목록 같은 create 항목이 있어야 한다");
  const json = JSON.stringify(res);
  assert.equal(json.includes("이 레포는 docs-two"), false, "README 본문이 응답에 있으면 안 된다");
  assert.equal(json.includes("머리말 템플릿"), true, "노트는 남고");
  for (const a of res.actions) assert.equal("content" in a, false);
});

test("계약 음성: 본문 필드·잘못된 해시·잘못된 source.kind·잘못된 coverage 상태는 거부된다", async () => {
  const out = await runKnowledgeInitDryRun({ repo: "docs-two" }, { allowedRepoIds: ALLOWED, loadSnapshot: loaderFor(snapshotFixture()) });
  const good = out.response;
  const contract = loadInitContract();
  assert.deepEqual(schemaErrors(good, contract.output, contract, "output"), []);

  const withBody = structuredClone(good);
  withBody.actions[0].content = "# 본문";
  assert.ok(outputErrors(withBody).length > 0, "action.content는 허용되지 않는다");

  const badHash = { ...structuredClone(good), plan_hash: "XYZ" };
  assert.ok(outputErrors(badHash).length > 0, "plan_hash 형식 위반");

  const badKind = structuredClone(good);
  badKind.source.kind = "builtin";
  assert.ok(outputErrors(badKind).length > 0, "예약 kind는 아직 허용하지 않는다");

  const badState = structuredClone(good);
  badState.coverage.state = "weird";
  assert.ok(outputErrors(badState).length > 0, "coverage.state enum 위반");

  const badSha = { ...structuredClone(good), source_revision: "short" };
  assert.ok(outputErrors(badSha).length > 0, "source_revision은 40자 SHA");

  const extraTop = { ...structuredClone(good), base: "main" };
  assert.ok(outputErrors(extraTop).length > 0, "추가 최상위 필드는 거부");
});

test("F1 회귀: 매니페스트 중복 id가 있으면 structure_error, verified false, manifest_sha null (거짓 성공 금지)", async () => {
  const dupSnapshot = memorySnapshot({
    dirs: ["docs/adr", "docs/decisions"],
    files: { "README.md": README_OK, "docs/adr/a.md": fm("ADR-0001"), "docs/decisions/b.md": fm("ADR-0001", "decision") },
  });
  const out = await runKnowledgeInitDryRun({ repo: "docs-two" }, { allowedRepoIds: ALLOWED, loadSnapshot: loaderFor(dupSnapshot) });
  assert.equal(out.ok, true, JSON.stringify(out));
  assert.deepEqual(outputErrors(out.response), []);
  assert.equal(out.response.coverage.state, "structure_error");
  assert.equal(out.response.coverage.verified, false);
  assert.equal(out.response.coverage.manifest_sha, null);
  assert.ok(out.response.errors.length > 0, "구조 오류가 응답 errors에 나와야 한다");
});

// N1: verified는 목록 파일을 생성본과 비교한 결과까지 본 경우에만 true다.
test("N1 drift: 목록 파일이 생성본과 같으면 ok·verified true, 다르면 drift·verified false, 없으면 manifest_missing", async () => {
  const files = { "README.md": README_OK, "docs/adr/ADR-0001.md": fm("ADR-0001") };
  const generated = serializeManifest(buildManifestFromSource(memorySnapshot({ dirs: ["docs/adr"], files }).source).manifest);

  const same = await runKnowledgeInitDryRun({ repo: "docs-two" }, {
    allowedRepoIds: ALLOWED,
    loadSnapshot: loaderFor(memorySnapshot({ dirs: ["docs/adr"], files: { ...files, [MANIFEST_FILE]: generated } })),
  });
  assert.equal(same.ok, true, JSON.stringify(same));
  assert.equal(same.response.coverage.state, "ok");
  assert.equal(same.response.coverage.verified, true);

  const stale = await runKnowledgeInitDryRun({ repo: "docs-two" }, {
    allowedRepoIds: ALLOWED,
    loadSnapshot: loaderFor(memorySnapshot({ dirs: ["docs/adr"], files: { ...files, [MANIFEST_FILE]: "{}\n" } })),
  });
  assert.equal(stale.ok, true);
  assert.equal(stale.response.coverage.state, "drift");
  assert.equal(stale.response.coverage.verified, false, "원본과 다른 목록을 검증 성공으로 보면 안 된다");
  assert.deepEqual(outputErrors(stale.response), []);

  const missing = await runKnowledgeInitDryRun({ repo: "docs-two" }, {
    allowedRepoIds: ALLOWED,
    loadSnapshot: loaderFor(memorySnapshot({ dirs: ["docs/adr"], files })),
  });
  assert.equal(missing.response.coverage.state, "manifest_missing");
  assert.equal(missing.response.coverage.verified, false);
});

test("N1: manifestFileState는 없음·구조 오류(비교 안 함)·같음·다름을 구분한다", () => {
  const files = { "README.md": README_OK, "docs/adr/ADR-0001.md": fm("ADR-0001") };
  const source = memorySnapshot({ dirs: ["docs/adr"], files }).source;
  assert.equal(manifestFileState(source, []), "missing");
  const withFile = memorySnapshot({ dirs: ["docs/adr"], files: { ...files, [MANIFEST_FILE]: "x" } }).source;
  assert.equal(manifestFileState(withFile, ["duplicate id"]), "unchecked");
  assert.equal(manifestFileState(withFile, []), "differs");
});

test("입력 거부: base·ref 같은 추가 입력과 허용 목록 밖 repo는 원천을 읽기 전에 거부된다", async () => {
  const counter = { n: 0 };
  const loader = loaderFor(snapshotFixture(), counter);
  for (const args of [{ repo: "docs-two", base: "main" }, { repo: "docs-two", ref: "x" }, { repo: "other" }, {}]) {
    const out = await runKnowledgeInitDryRun(args, { allowedRepoIds: ALLOWED, loadSnapshot: loader });
    assert.equal(out.ok, false);
    assert.ok(out.errors.length > 0);
  }
  assert.equal(counter.n, 0, "입력이 거부되면 원천을 읽지 않는다");
});

test("원천 실패: loadSnapshot이 던지면 고정 코드 하나만 나온다(원문 메시지 없음)", async () => {
  const out = await runKnowledgeInitDryRun({ repo: "docs-two" }, {
    allowedRepoIds: ALLOWED,
    loadSnapshot: async () => { throw new Error("secret-token-in-message"); },
  });
  assert.deepEqual(out, { ok: false, errors: ["source: unavailable"] });
  assert.equal(JSON.stringify(out).includes("secret"), false);
});

test("네트워크 0: dry-run 중 fetch가 한 번도 불리지 않는다", async () => {
  const realFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => { calls += 1; throw new Error("network must not be used"); };
  try {
    const out = await runKnowledgeInitDryRun({ repo: "docs-two" }, { allowedRepoIds: ALLOWED, loadSnapshot: loaderFor(snapshotFixture()) });
    assert.equal(out.ok, true);
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.equal(calls, 0);
});

test("writer 미사용: 핸들러 파일은 쓰기 모듈을 import 하지 않고 fetch를 직접 부르지 않는다", () => {
  const src = fs.readFileSync(fileURLToPath(new URL("../src/tools/knowledge-init.mjs", import.meta.url)), "utf8");
  assert.equal(src.includes("knowledge-init-writer"), false);
  assert.equal(src.includes("knowledge-github"), false);
  assert.equal(/\bfetch\s*\(/.test(src), false);
});

test("미등록: app.mjs에 knowledge_init 도구 등록이 없다(Owner 승인 전)", () => {
  const app = fs.readFileSync(fileURLToPath(new URL("../src/app.mjs", import.meta.url)), "utf8");
  assert.equal(app.includes("knowledge_init"), false);
  assert.equal(app.includes("knowledge-init"), false);
  assert.equal(app.includes("runKnowledgeInitDryRun"), false);
});
