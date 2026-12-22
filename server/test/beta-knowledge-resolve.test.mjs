// RPL-357 3단계: knowledge_resolve 서버 도구 테스트 (node:test). 네트워크 없이 가짜 GitHub 픽스처만 쓴다.
import assert from "node:assert/strict";
import { beforeEach, describe, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer, buildTools } from "../src/app.mjs";
import {
  MAX_RESULTS, loadKnowledgeRepos, outputErrors, runKnowledgeResolve, summaryLine, validateToolInput,
} from "../src/tools/knowledge-resolve.mjs";
import { DEFAULT_TOTAL_BUDGET_MS } from "../../scripts/lib/knowledge-github.mjs";
import { buildRepoFixture, fakeGithub } from "./fixtures/fake-github.mjs";
import { clearGithubSnapshotCache } from "../../scripts/lib/knowledge-github.mjs";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPOS = [
  { id: "docs-a", remote: "https://github.com/acme/docs-a", branch: "main" },
  { id: "docs-b", remote: "https://github.com/acme/docs-b", branch: "main" },
];
const ALLOWED = REPOS.map(r => r.id);
// 공개 허용 목록(RPL-357 공개 베타). 테스트 기본 환경은 두 레포를 허용한다. 허용 목록 자체는 beta-knowledge-public-allowlist.test.mjs가 검사한다.
const ALLOW_ENV = { OHMYAI_KNOWLEDGE_PUBLIC_ALLOWLIST: "acme/docs-a,acme/docs-b" };
const ADR = "---\nid: ADR-0001\nstatus: accepted\n---\n# ADR-0001 retriever 결정\n";
const DRAFT = "---\nid: SPEC-1\nstatus: draft\n---\n# SPEC-1 retriever 명세\n";
const A_FILES = { "README.md": "# docs-a\n", "adr/ADR-0001-x.md": ADR, "spec/SPEC-1.md": DRAFT };

const fixtureA = () => buildRepoFixture({ files: A_FILES });
const fixtureB = () => buildRepoFixture({ files: { "README.md": "# b\n", "adr/ADR-0009-b.md": "---\nid: ADR-0009\nstatus: accepted\n---\n# b\n" }, truncated: true });

async function run(args, { repoFixtures, faults, env = ALLOW_ENV, repos = REPOS } = {}) {
  const gh = fakeGithub(repoFixtures, { faults });
  const out = await runKnowledgeResolve(args, { repos, env, fetchImpl: gh.fetchImpl, readOptions: { timeoutMs: 200 } });
  return { out, record: gh.record };
}

beforeEach(() => clearGithubSnapshotCache());

describe("호출 예산과 캐시 (람다 제한시간)", () => {
  test("전체 예산을 다 쓴 레포는 timeout으로 남고, 응답은 그대로 돌아온다", async () => {
    const { out } = await run({ topic: "retriever" }, {
      repoFixtures: { "acme/docs-a": fixtureA(), "acme/docs-b": fixtureB() },
      faults: {},
    });
    assert.equal(out.coverage["docs-a"].state, "ok");
    const zero = await runKnowledgeResolve({ topic: "retriever" }, {
      repos: REPOS, env: ALLOW_ENV, fetchImpl: fakeGithub({ "acme/docs-a": fixtureA(), "acme/docs-b": fixtureB() }).fetchImpl,
      readOptions: { totalBudgetMs: 0 },
    });
    assert.equal(zero.coverage["docs-a"].reason, "timeout");
    assert.equal(zero.coverage["docs-b"].reason, "timeout");
    assert.equal(zero.results.length, 0);
    assert.equal(zero.counts.warnings, 2);
    assert.deepEqual(outputErrors(zero), []);
  });

  test("같은 커밋으로 두 번 부르면 두 번째는 레포당 ref 조회 한 번만 한다", async () => {
    const repoFixtures = { "acme/docs-a": fixtureA(), "acme/docs-b": fixtureB() };
    const gh = fakeGithub(repoFixtures);
    const args = { topic: "retriever", repos: ["docs-a"] };
    await runKnowledgeResolve(args, { repos: REPOS, env: ALLOW_ENV, fetchImpl: gh.fetchImpl, readOptions: {} });
    const n1 = gh.record.length;
    const second = await runKnowledgeResolve(args, { repos: REPOS, env: ALLOW_ENV, fetchImpl: gh.fetchImpl, readOptions: {} });
    // 두 번째 호출은 공개 여부 확인 GET과 ref GET 두 개만 보낸다. 커밋·트리·blob은 다시 받지 않는다.
    const added = gh.record.slice(n1).map(r => new URL(r.url).pathname);
    assert.equal(added.length, 2, `추가 요청 ${added.length}건: ${added.join(", ")}`);
    assert.equal(added.some(p => /\/git\/(commits|trees|blobs)\//.test(p)), false, "캐시가 있는데 트리·blob을 다시 읽었다");
    assert.equal(second.coverage["docs-a"].state, "ok");
    assert.equal(second.results.some(r => r.id === "ADR-0001"), true);
  });

  test("기본 전체 예산은 람다 FUNCTION_TIMEOUT 안에 있다(스크립트에서 읽어 비교)", () => {
    const script = fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "deploy", "lambda-pilot.sh"), "utf8");
    const limit = Number(/^FUNCTION_TIMEOUT=(\d+)/m.exec(script)[1]) * 1000;
    assert.ok(DEFAULT_TOTAL_BUDGET_MS < limit);
  });
});

describe("입력 검사", () => {
  const ok = args => validateToolInput(args, { allowedRepoIds: ALLOWED });

  test("빈 입력과 허용 목록 안의 입력은 통과한다", () => {
    assert.deepEqual(ok({}), []);
    assert.deepEqual(ok({ topic: "retriever", repos: ["docs-a"], types: ["adr"], include_draft: true, include_partial: false }), []);
  });

  test("알 수 없는 필드, 허용 밖 repo, 중복 repo, 빈 배열, 잘못된 type은 거부한다", () => {
    assert.ok(ok({ offline: true }).length > 0, "offline 입력은 없다(설계 §5.0)");
    assert.ok(ok({ base: "main" }).length > 0, "base 같은 ref 입력은 받지 않는다");
    assert.ok(ok({ repos: ["evil"] }).includes("input.repos: not_allowed"));
    assert.ok(ok({ repos: ["docs-a", "docs-a"] }).includes("input.repos: uniqueItems"));
    assert.ok(ok({ repos: [] }).includes("input.repos: minItems"));
    assert.ok(ok({ types: ["history-x"] }).length > 0);
    assert.ok(ok({ topic: "" }).length > 0);
  });

  test("거부 문구에는 입력 값이 들어가지 않는다", () => {
    const errs = ok({ repos: ["https://attacker.example/x"] });
    assert.ok(errs.length > 0);
    assert.equal(errs.join(" ").includes("attacker"), false);
  });
});

describe("허용 레포 목록", () => {
  test("config/knowledge-repos.json의 4개 id와 같다", () => {
    assert.deepEqual(loadKnowledgeRepos().map(r => r.id), [
      "harness-foundation-docs", "carelog-architecture", "finance-harness-architecture", "shared-ai-architecture",
    ]);
  });
});

describe("정상 조회와 레포 격리", () => {
  test("ok 레포는 판정 결과를 주고, truncated 레포는 structure_error로 빠진다", async () => {
    const fa = fixtureA();
    const { out } = await run({ topic: "retriever" }, { repoFixtures: { "acme/docs-a": fa, "acme/docs-b": fixtureB() } });
    assert.deepEqual(outputErrors(out), []);
    // v2: 6개 필드 전부 비교한다(source_kind·source_revision 포함). 느슨한 비교로 바꾸지 않는다.
    assert.deepEqual(out.coverage["docs-a"], {
      state: "ok", reason: null, manifest_sha: fa.commitSha, verified: true, source_kind: "git", source_revision: fa.commitSha,
    });
    assert.equal(out.coverage["docs-b"].state, "structure_error");
    assert.equal(out.coverage["docs-b"].reason, "tree_truncated");
    assert.equal(out.coverage["docs-b"].verified, false);
    const eff = out.results.find(r => r.id === "ADR-0001");
    assert.ok(eff, "ADR-0001이 결과에 없다");
    assert.equal(eff.eligibility, "effective");
    assert.equal(eff.verified, true);
    assert.equal(out.results.some(r => r.repo === "docs-b"), false, "실패 레포의 결과가 섞였다");
    assert.ok(out.warnings.some(w => w.repo === "docs-b" && w.code === "tree_truncated"));
    assert.equal(out.source, "github");
    assert.equal(out.tool_schema_version, 2);
  });

  test("기본은 draft를 숨기고, include_draft면 보인다", async () => {
    const repoFixtures = { "acme/docs-a": fixtureA(), "acme/docs-b": fixtureB() };
    const def = await run({ topic: "retriever", repos: ["docs-a"] }, { repoFixtures });
    assert.equal(def.out.results.some(r => r.id === "SPEC-1"), false);
    assert.ok(def.out.excluded.some(e => e.id === "SPEC-1" && e.reason === "draft_hidden"));
    const withDraft = await run({ topic: "retriever", repos: ["docs-a"], include_draft: true }, { repoFixtures });
    assert.ok(withDraft.out.results.some(r => r.id === "SPEC-1" && r.eligibility === "draft"));
  });

  test("repos 입력으로 고른 레포만 요청하고, types 필터가 적용된다", async () => {
    const { out, record } = await run({ repos: ["docs-a"], types: ["adr"], include_draft: true }, {
      repoFixtures: { "acme/docs-a": fixtureA(), "acme/docs-b": fixtureB() },
    });
    assert.deepEqual(Object.keys(out.coverage), ["docs-a"]);
    // 공개 여부 확인(/repos/acme/docs-a)과 레포 내용 요청(/repos/acme/docs-a/...) 모두 docs-a만 가리킨다.
    assert.ok(record.every(r => {
      const p = new URL(r.url).pathname;
      return p === "/repos/acme/docs-a" || p.startsWith("/repos/acme/docs-a/");
    }), "다른 레포를 요청했다");
    assert.ok(out.results.every(r => r.type === "adr"));
  });

  test("결과가 상한을 넘으면 잘리고 truncated_results로 표시된다", async () => {
    const files = { "README.md": "# a\n" };
    for (let i = 0; i < MAX_RESULTS + 5; i++) {
      files[`adr/ADR-${String(i + 1).padStart(4, "0")}-x.md`] = `---\nid: ADR-${String(i + 1).padStart(4, "0")}\nstatus: accepted\n---\n# retriever ${i}\n`;
    }
    const { out } = await run({ topic: "retriever" }, { repoFixtures: { "acme/docs-a": buildRepoFixture({ files }) }, repos: [REPOS[0]] });
    assert.equal(out.results.length, MAX_RESULTS);
    assert.equal(out.truncated_results.results, true);
    assert.equal(out.counts.results, MAX_RESULTS + 5);
    assert.deepEqual(outputErrors(out), []);
  });
});

describe("실패 모드별 coverage", () => {
  const ok = fixtureA();
  const cases = [
    ["401", { "/repos/acme/docs-a/git/ref/": { status: 401 } }, "unreachable", "github_unauthorized"],
    ["403", { "/repos/acme/docs-a/git/ref/": { status: 403 } }, "unreachable", "github_forbidden"],
    ["429", { "/repos/acme/docs-a/git/ref/": { status: 429 } }, "unreachable", "github_rate_limited"],
    ["404", { "/repos/acme/docs-a/git/ref/": { status: 404 } }, "unreachable", "github_not_found"],
    ["timeout", { "/repos/acme/docs-a/git/trees/": { hang: true } }, "unreachable", "timeout"],
    ["network", { "/repos/acme/docs-a/git/ref/": { networkError: true } }, "unreachable", "network_error"],
  ];
  for (const [label, faults, state, reason] of cases) {
    test(`${label} → ${state}/${reason}, 다른 레포 결과는 그대로`, async () => {
      const { out } = await run({ topic: "retriever" }, {
        repoFixtures: { "acme/docs-a": ok, "acme/docs-b": fixtureB() },
        faults,
      });
      assert.equal(out.coverage["docs-a"].state, state);
      assert.equal(out.coverage["docs-a"].reason, reason);
      assert.equal(out.results.some(r => r.repo === "docs-a"), false);
      assert.equal(out.coverage["docs-b"].state, "structure_error", "docs-b 판정이 다른 레포 실패에 영향 받았다");
      assert.ok(out.warnings.some(w => w.repo === "docs-a" && w.code === reason));
    });
  }

  test("drift → 결과 제외(state drift)", async () => {
    const bad = buildRepoFixture({ files: A_FILES, manifest: '{"schema_version":1,"source":"x","documents":[]}\n' });
    const { out } = await run({ topic: "retriever" }, { repoFixtures: { "acme/docs-a": bad }, repos: [REPOS[0]] });
    assert.equal(out.coverage["docs-a"].state, "drift");
    assert.equal(out.coverage["docs-a"].verified, false);
    assert.equal(out.results.length, 0);
  });

  test("manifest 없음 → manifest_missing", async () => {
    const { out } = await run({ topic: "retriever" }, { repoFixtures: { "acme/docs-a": buildRepoFixture({ files: A_FILES, manifest: "missing" }) }, repos: [REPOS[0]] });
    assert.equal(out.coverage["docs-a"].state, "manifest_missing");
  });

  test("하위 .gitignore → structure_error(nested_gitignore), 결과 없음", async () => {
    const files = { ...A_FILES, "adr/.gitignore": "*.tmp\n" };
    const { out } = await run({ topic: "retriever" }, { repoFixtures: { "acme/docs-a": buildRepoFixture({ files }) }, repos: [REPOS[0]] });
    assert.equal(out.coverage["docs-a"].state, "structure_error");
    assert.equal(out.coverage["docs-a"].reason, "nested_gitignore");
  });

  test("무시 대상 문서는 결과와 제외 목록 모두에 없다", async () => {
    const files = { ...A_FILES, ".gitignore": "spec/\n" };
    const { out } = await run({ topic: "retriever", include_draft: true }, { repoFixtures: { "acme/docs-a": buildRepoFixture({ files }) }, repos: [REPOS[0]] });
    assert.equal(out.results.some(r => r.id === "SPEC-1") || out.excluded.some(e => e.id === "SPEC-1"), false);
    assert.equal(out.coverage["docs-a"].state, "ok");
  });
});

describe("토큰과 응답 노출", () => {
  test("토큰은 Authorization 헤더로만 가고, 성공·실패 응답 어디에도 나오지 않는다", async () => {
    const token = "ghp_TOKEN_SHOULD_NOT_APPEAR_42";
    const repoFixtures = { "acme/docs-a": fixtureA(), "acme/docs-b": fixtureB() };
    const okRun = await run({ topic: "retriever" }, { repoFixtures, env: { ...ALLOW_ENV, OHMYAI_GITHUB_TOKEN: token } });
    assert.equal(okRun.record[0].headers.Authorization, `Bearer ${token}`);
    assert.equal(JSON.stringify(okRun.out).includes(token), false);
    const failRun = await run({ topic: "retriever" }, {
      repoFixtures,
      env: { ...ALLOW_ENV, OHMYAI_GITHUB_TOKEN: token },
      faults: { "/repos/acme/docs-a/git/ref/": { status: 403, body: `bad ${token}` } },
    });
    assert.equal(JSON.stringify(failRun.out).includes(token), false);
  });

  test("토큰이 없으면 Authorization 헤더를 보내지 않는다", async () => {
    const { record } = await run({ topic: "retriever" }, { repoFixtures: { "acme/docs-a": fixtureA() }, repos: [REPOS[0]] });
    assert.equal("Authorization" in record[0].headers, false);
  });

  test("요약 한 줄은 레포 상태만 담고 토큰을 담지 않는다", async () => {
    const { out } = await run({ topic: "retriever" }, { repoFixtures: { "acme/docs-a": fixtureA(), "acme/docs-b": fixtureB() } });
    const line = summaryLine(out);
    assert.match(line, /docs-a=ok/);
    assert.match(line, /docs-b=structure_error/);
  });
});

describe("MCP 등록 (tools/list·tools/call)", () => {
  const knowledgeRepos = REPOS;
  const repoFixtures = { "acme/docs-a": fixtureA(), "acme/docs-b": fixtureB() };

  test("노출 게이트(OHMYAI_KNOWLEDGE_TOOL=on)를 켜면 buildTools에 읽기 전용 knowledge_resolve가 있고 knowledge_init은 없다", () => {
    const tools = buildTools({ knowledgeRepos, env: { OHMYAI_KNOWLEDGE_TOOL: "on" } });
    const t = tools.find(x => x.name === "knowledge_resolve");
    assert.ok(t, "knowledge_resolve 가 없다");
    assert.equal(t.annotations.readOnlyHint, true);
    assert.equal(t.annotations.destructiveHint, false);
    assert.equal(tools.some(x => /init/.test(x.name)), false, "쓰기 도구가 등록됐다");
  });

  test("계약·허용 목록을 못 읽으면 knowledge_resolve만 빠지고 기존 도구는 남는다(배포 패키지 누락 대비)", () => {
    const tools = buildTools({ knowledgeRepos: "not-a-list", env: { OHMYAI_KNOWLEDGE_TOOL: "on" } });
    assert.equal(tools.some(t => t.name === "knowledge_resolve"), false);
    assert.ok(tools.some(t => t.name === "model_policy"), "model_policy 가 빠졌다");
    assert.ok(tools.some(t => t.name === "tech_hive_check_draft"), "tech_hive_check_draft 가 빠졌다");
  });

  test("tools/list에 나오고, tools/call이 구조화 결과와 한 줄 요약을 준다", async () => {
    const server = createMcpServer({ knowledgeRepos, knowledgeFetch: fakeGithub(repoFixtures).fetchImpl, env: { ...ALLOW_ENV, OHMYAI_KNOWLEDGE_TOOL: "on" } });
    const [clientT, serverT] = InMemoryTransport.createLinkedPair();
    await server.connect(serverT);
    const client = new Client({ name: "knowledge-test", version: "0.0.0" });
    await client.connect(clientT);
    try {
      const { tools } = await client.listTools();
      const listed = tools.find(t => t.name === "knowledge_resolve");
      assert.ok(listed, "tools/list 에 knowledge_resolve 가 없다");
      assert.equal(listed.annotations.readOnlyHint, true);

      const res = await client.callTool({ name: "knowledge_resolve", arguments: { topic: "retriever", repos: ["docs-a"] } });
      assert.notEqual(res.isError, true);
      assert.equal(res.structuredContent.coverage["docs-a"].state, "ok");
      assert.match(res.content[0].text, /knowledge_resolve:/);

      const bad = await client.callTool({ name: "knowledge_resolve", arguments: { repos: ["https://attacker.example"] } });
      assert.equal(bad.isError, true);
      assert.equal(JSON.stringify(bad).includes("attacker"), false, "거부 응답에 입력 값이 되돌아왔다");
    } finally {
      await client.close();
      await server.close();
    }
  });
});
