// RPL-573 스키마 v2 테스트 (node:test). 설계: docs/architecture/knowledge-mcp-tools.md §12.
// 가짜 GitHub 픽스처와 메모리 원천만 쓴다. 네트워크·파일시스템 쓰기는 없다.
// 검사: v2 필드(effective_from, coverage 6개, source_kind·source_revision), 5종 state, 추가 속성 거부,
// effective_from 형식 오류 경고(응답에 나온 문서만), doc_missing → source_removed(MCP v2 전용),
// CLI 경로(v2 옵션 없음)에는 새 필드·항목이 없음, json-schema-lite의 객체형 additionalProperties.
import assert from "node:assert/strict";
import { beforeEach, describe, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer } from "../src/app.mjs";
import { outputErrors, runKnowledgeResolve } from "../src/tools/knowledge-resolve.mjs";
import { schemaErrors } from "../src/tools/json-schema-lite.mjs";
import { buildManifestFromSource, judgeSnapshot, serializeManifest, MANIFEST_FILE } from "../../scripts/lib/knowledge-core.mjs";
import { clearGithubSnapshotCache } from "../../scripts/lib/knowledge-github.mjs";
import { buildRepoFixture, fakeGithub } from "./fixtures/fake-github.mjs";

const REPO = { id: "docs-a", remote: "https://github.com/acme/docs-a", branch: "main" };
const ALLOW_ENV = { OHMYAI_KNOWLEDGE_PUBLIC_ALLOWLIST: "acme/docs-a" };
const FILES = {
  "README.md": "# docs-a\n",
  "adr/ADR-0001-valid.md": "---\nid: ADR-0001\nstatus: accepted\neffective_from: 2026-08-26\n---\n# ADR-0001 retriever 결정\n",
  "adr/ADR-0002-bad.md": "---\nid: ADR-0002\nstatus: accepted\neffective_from: 2026-02-30\n---\n# ADR-0002 retriever 잘못된 날짜\n",
  "adr/ADR-0003-time.md": "---\nid: ADR-0003\nstatus: accepted\neffective_from: 2026-12-31T09:00:00+09:00\n---\n# ADR-0003 retriever 시각\n",
  "adr/ADR-0005-empty.md": "---\nid: ADR-0005\nstatus: accepted\neffective_from:\n---\n# ADR-0005 retriever 빈 값\n",
  "adr/ADR-0006-none.md": "---\nid: ADR-0006\nstatus: accepted\n---\n# ADR-0006 retriever 키 없음\n",
  "adr/ADR-0004-future.md": "---\nid: ADR-0004\nstatus: accepted\neffective_from: 2099-01-01\n---\n# ADR-0004 retriever 미래 발효\n",
};

const fixture = () => buildRepoFixture({ files: FILES });
const run = (args, { env = ALLOW_ENV } = {}) => runKnowledgeResolve(args, {
  repos: [REPO], env, fetchImpl: fakeGithub({ "acme/docs-a": fixture() }).fetchImpl, readOptions: { timeoutMs: 200 },
});
const byId = (list, id) => list.find(x => x.id === id);

beforeEach(() => clearGithubSnapshotCache());

describe("MCP v2 응답 형태", () => {
  test("tool_schema_version 2, 계약 검사 통과", async () => {
    const out = await run({ topic: "retriever" });
    assert.equal(out.tool_schema_version, 2);
    assert.deepEqual(outputErrors(out), []);
  });

  test("coverage는 6개 필드만 가진다. source_kind는 git, source_revision은 manifest_sha와 같다", async () => {
    const out = await run({ topic: "retriever" });
    const c = out.coverage["docs-a"];
    assert.deepEqual(Object.keys(c).sort(), ["manifest_sha", "reason", "source_kind", "source_revision", "state", "verified"]);
    assert.equal(c.state, "ok");
    assert.equal(c.source_kind, "git");
    assert.match(c.manifest_sha, /^[0-9a-f]{40}$/);
    assert.equal(c.source_revision, c.manifest_sha);
    assert.equal(c.verified, true);
  });

  test("읽지 못한 원천은 manifest_sha와 source_revision이 둘 다 null이다", async () => {
    const out = await run({ topic: "retriever" }, { env: {} });
    const c = out.coverage["docs-a"];
    assert.equal(c.state, "unreachable");
    assert.equal(c.manifest_sha, null);
    assert.equal(c.source_revision, null);
    assert.equal(c.verified, false);
    assert.deepEqual(outputErrors(out), []);
  });

  test("results 항목에 effective_from이 있다: 올바른 날짜만 값, 그 밖은 null", async () => {
    const out = await run({ topic: "retriever" });
    assert.equal(byId(out.results, "ADR-0001").effective_from, "2026-08-26");
    assert.equal(byId(out.results, "ADR-0002").effective_from, null);
    assert.equal(byId(out.results, "ADR-0003").effective_from, null);
    assert.equal(byId(out.results, "ADR-0005").effective_from, null);
    assert.equal(byId(out.results, "ADR-0006").effective_from, null);
  });

  test("effective_from은 eligibility를 바꾸지 않는다(미래 날짜도 effective 그대로)", async () => {
    const out = await run({ topic: "retriever" });
    assert.equal(byId(out.results, "ADR-0003").eligibility, "effective");
    assert.equal(byId(out.results, "ADR-0002").eligibility, "effective");
  });

  test("유효한 미래 effective_from(2099-01-01)은 날짜만 표시하고 eligibility를 바꾸지 않으며 경고도 내지 않는다", async () => {
    const out = await run({ topic: "retriever" });
    const future = byId(out.results, "ADR-0004");
    assert.equal(future.effective_from, "2099-01-01");
    assert.equal(future.eligibility, "effective");
    assert.equal(future.eligibility, byId(out.results, "ADR-0001").eligibility);
    assert.ok(!out.warnings.some(w => w.message.includes("ADR-0004")));
  });

  test("effective_from 형식 오류 경고는 응답에 나온 문서에만 나오고 원문 값을 담지 않는다", async () => {
    const out = await run({ topic: "retriever" });
    const warn = out.warnings.filter(w => w.code === "effective_from_invalid");
    assert.deepEqual(warn.map(w => w.message.split(":")[0]).sort(), ["ADR-0002", "ADR-0003"]);
    for (const w of warn) {
      assert.ok(!w.message.includes("2026-02-30"));
      assert.ok(!w.message.includes("09:00"));
    }
  });

  test("응답에 나오지 않은 문서(타입 필터로 빠진 문서)는 경고를 내지 않는다", async () => {
    const out = await run({ topic: "retriever", types: ["decision"] });
    assert.equal(out.results.length, 0);
    assert.equal(out.warnings.filter(w => w.code === "effective_from_invalid").length, 0);
  });
});

describe("계약 검사기 (5종 state·추가 속성 거부)", () => {
  const base = async () => structuredClone(await run({ topic: "retriever" }));

  test("state가 5종 밖이면 거부한다(CLI 전용 offline·stale_clone·remote_mismatch 포함)", async () => {
    for (const state of ["offline", "stale_clone", "remote_mismatch", "fetched"]) {
      const out = await base();
      out.coverage["docs-a"].state = state;
      assert.ok(outputErrors(out).length > 0, state);
    }
  });

  test("coverage에 CLI 전용 fetched가 있으면 거부한다", async () => {
    const out = await base();
    out.coverage["docs-a"].fetched = true;
    assert.ok(outputErrors(out).length > 0);
  });

  test("SHA 형식: 40자 또는 64자 소문자 16진수만 허용한다", async () => {
    for (const sha of ["abc", "A".repeat(40), "a".repeat(41)]) {
      const out = await base();
      out.coverage["docs-a"].manifest_sha = sha;
      out.coverage["docs-a"].source_revision = sha;
      assert.ok(outputErrors(out).length > 0, sha);
    }
    const ok64 = await base();
    ok64.coverage["docs-a"].manifest_sha = "b".repeat(64);
    ok64.coverage["docs-a"].source_revision = "b".repeat(64);
    assert.deepEqual(outputErrors(ok64), []);
  });

  test("source_kind는 git 고정이다", async () => {
    const out = await base();
    out.coverage["docs-a"].source_kind = "github";
    assert.ok(outputErrors(out).length > 0);
  });

  test("results 항목의 effective_from이 날짜 형식이 아니면 거부한다", async () => {
    const out = await base();
    byId(out.results, "ADR-0001").effective_from = "2026-08-26T00:00:00Z";
    assert.ok(outputErrors(out).length > 0);
  });

  test("json-schema-lite는 객체형 additionalProperties를 검사한다", () => {
    const schema = {
      type: "object",
      additionalProperties: { type: "object", additionalProperties: false, properties: { y: { type: "number" } } },
    };
    assert.deepEqual(schemaErrors({ r: { y: 1 } }, schema, schema, "v"), []);
    assert.ok(schemaErrors({ r: { y: 1, z: 2 } }, schema, schema, "v").length > 0);
    assert.ok(schemaErrors({ r: { y: "x" } }, schema, schema, "v").length > 0);
  });
});

describe("입력 오류 문구의 도구별 버전", () => {
  test("knowledge_resolve 입력 오류는 tool_schema_version 2를 쓴다", async () => {
    const server = createMcpServer({
      knowledgeRepos: [REPO], knowledgeFetch: fakeGithub({ "acme/docs-a": fixture() }).fetchImpl,
      env: { ...ALLOW_ENV, OHMYAI_KNOWLEDGE_TOOL: "on" },
    });
    const [clientT, serverT] = InMemoryTransport.createLinkedPair();
    await server.connect(serverT);
    const client = new Client({ name: "knowledge-v2-test", version: "0.0.0" });
    await client.connect(clientT);
    try {
      const res = await client.callTool({ name: "knowledge_resolve", arguments: { rank: "relevance" } });
      assert.equal(res.isError, true);
      assert.match(res.content[0].text, /^입력이 계약\(tool_schema_version 2\)과 맞지 않습니다: /);
    } finally {
      await client.close();
      await server.close();
    }
  });
});

describe("INV-02 반환 항목의 출처 (v2)", () => {
  test("INV-02 모든 항목은 repo·path가 있고, 그 레포의 source_revision은 null이 아닌 커밋 SHA다", async () => {
    const out = await run({ topic: "retriever" });
    const items = [...out.results, ...out.excluded];
    assert.ok(items.length > 0, "검사할 항목이 없다");
    for (const item of items) {
      assert.equal(typeof item.repo, "string");
      assert.equal(typeof item.path, "string");
      const rev = out.coverage[item.repo]?.source_revision;
      assert.match(rev, /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/, `${item.id}의 source_revision이 커밋 SHA가 아니다`);
    }
  });
});

describe("doc_missing → source_removed (MCP v2)와 CLI 경로 무변경", () => {
  // 목록에는 있고 원천에는 파일이 없는 문서. 실제 GitHub 원천에서는 drift가 먼저 나므로 메모리 원천으로만 만든다.
  function sourceWithMissing() {
    const files = {
      "spec/KEEP.md": "---\nid: SPEC-1\nstatus: accepted\n---\n# SPEC-1 명세\n",
      "spec/GONE.md": "---\nid: SPEC-9\nstatus: accepted\nsupersedes: []\n---\n# SPEC-9 삭제된 명세\n",
    };
    const built = buildManifestFromSource({
      listMarkdown: () => Object.keys(files).sort(),
      isIgnored: () => false,
      readFile: rel => files[rel],
      exists: rel => rel in files,
    });
    files[MANIFEST_FILE] = serializeManifest(built.manifest);
    const missing = new Set(["spec/GONE.md"]);
    return {
      listMarkdown: () => Object.keys(files).filter(p => p.endsWith(".md")).sort(),
      isIgnored: () => false,
      readFile: rel => files[rel],
      exists: rel => rel in files && !missing.has(rel),
    };
  }
  const opts = { types: ["spec", "adr", "decision"], includeDraft: false, noPartial: false };

  test("INV-07 v2: 원천에서 사라진 문서는 excluded에 source_removed로 남고 title·effective_from은 null이다", () => {
    const snap = judgeSnapshot({ repoId: "docs-a", ref: "origin/main", source: sourceWithMissing(), opts, keys: [], v2: true });
    assert.equal(snap.state, "ok");
    const removed = byId(snap.judged.excluded, "SPEC-9");
    assert.equal(removed.reason, "source_removed");
    assert.equal(removed.title, null);
    assert.equal(removed.effective_from, null);
    assert.equal(removed.status, "accepted");
    assert.ok(snap.warnings.some(w => w.code === "doc_missing"));
    assert.ok(!snap.warnings.some(w => w.code === "effective_from_invalid"));
  });

  test("CLI 경로(v2 옵션 없음): excluded에 source_removed가 없고 항목에 effective_from 키가 없다", () => {
    const snap = judgeSnapshot({ repoId: "docs-a", ref: "origin/main", source: sourceWithMissing(), opts, keys: [] });
    assert.equal(snap.state, "ok");
    assert.equal(byId(snap.judged.excluded, "SPEC-9"), undefined);
    assert.deepEqual(snap.warnings.map(w => w.code), ["doc_missing"]);
    for (const r of [...snap.judged.results, ...snap.judged.excluded]) {
      assert.equal(Object.prototype.hasOwnProperty.call(r, "effective_from"), false);
    }
  });
});

describe("결정 기록 파일의 결정 (RPL-683)", () => {
  const LOG = ["---", "status: draft", "effective_from: 2026-01-01", "---", "# Decision Log", "",
    "## DEC-016 — retriever 분리", "", "**Status:** accepted", "",
    "## DEC-020 — retriever 시험", "", "**Status:** experiment", "",
    "## DEC-219 — retriever 문장형", "", "- 상태: 방향 승인. 발효 전 draft", ""].join("\n");
  const runWith = files => runKnowledgeResolve({ topic: "retriever" }, {
    repos: [REPO], env: ALLOW_ENV, fetchImpl: fakeGithub({ "acme/docs-a": buildRepoFixture({ files }) }).fetchImpl, readOptions: { timeoutMs: 200 },
  });

  test("서버도 같은 코어로 판정하고 기존 스키마를 지킨다. 결정은 문서 뒤에 붙는다", async () => {
    const out = await runWith({ ...FILES, "docs/decisions/decision-log.md": LOG });
    assert.deepEqual(outputErrors(out), []);
    assert.deepEqual(out.results.slice(-2).map(r => [r.id, r.eligibility, r.reason, r.effective_from, r.verified]), [["DEC-016", "effective", undefined, null, true], ["DEC-219", "uncertain", "decision_status_unreadable", null, true]]);
    assert.deepEqual(out.excluded.map(e => [e.id, e.reason, e.status_raw]), [["decision-log", "draft_hidden", undefined], ["DEC-020", "decision_not_accepted", "experiment"]]);
  });

  test("결정이 많아도 상한에서 기존 문서를 밀어내지 않는다", async () => {
    const many = Array.from({ length: 60 }, (_, i) => `## DEC-${300 + i} — retriever ${i}\n\n**Status:** accepted\n\n`).join("");
    const out = await runWith({ ...FILES, "docs/decisions/decision-log.md": `---\nstatus: draft\n---\n# Decision Log\n\n${many}` });
    const before = await run({ topic: "retriever" });
    assert.deepEqual(out.results.slice(0, before.results.length).map(r => r.id), before.results.map(r => r.id));
    assert.equal(out.counts.results, before.results.length + 60);
    assert.equal(out.truncated_results.results, true);
  });
});
