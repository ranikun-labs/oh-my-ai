// RPL-357 공개 베타: knowledge_resolve 노출 게이트(OHMYAI_KNOWLEDGE_TOOL) 테스트 (node:test).
// 네트워크를 쓰지 않는다. 가짜 GitHub 픽스처(fake-github.mjs)만 쓴다.
// 계약: knowledge_resolve는 OHMYAI_KNOWLEDGE_TOOL이 정확히 "on"이고 베타 모드가 꺼졌을 때만 등록된다.
// 등록 여부는 buildTools 결과 하나로 정해지므로 tools/list와 tools/call이 같은 범위를 본다.
import assert from "node:assert/strict";
import { beforeEach, describe, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer, buildTools } from "../src/app.mjs";
import { clearGithubSnapshotCache } from "../../scripts/lib/knowledge-github.mjs";
import { buildRepoFixture, fakeGithub } from "./fixtures/fake-github.mjs";

const REPOS = [
  { id: "docs-a", remote: "https://github.com/acme/docs-a", branch: "main" },
  { id: "docs-b", remote: "https://github.com/acme/docs-b", branch: "main" },
];
const ADR = "---\nid: ADR-0001\nstatus: accepted\n---\n# ADR-0001 retriever 결정\n";
const FIXTURES = () => ({
  "acme/docs-a": buildRepoFixture({ files: { "README.md": "# docs-a\n", "adr/ADR-0001-x.md": ADR } }),
  "acme/docs-b": buildRepoFixture({ files: { "README.md": "# b\n" } }),
});
const PUBLIC_ALLOW = { OHMYAI_KNOWLEDGE_PUBLIC_ALLOWLIST: "acme/docs-a,acme/docs-b" };
const KNOWLEDGE_ON = { OHMYAI_KNOWLEDGE_TOOL: "on" };
const HARNESS_BETA = ["harness_check", "harness_procedure", "harness_route"];
const KNOWLEDGE_CALL = { name: "knowledge_resolve", arguments: { topic: "retriever", repos: ["docs-a"] } };

const names = env => buildTools({ knowledgeRepos: REPOS, knowledgeFetch: fakeGithub(FIXTURES()).fetchImpl, env }).map(t => t.name).sort();

// tools/list와 tools/call을 실제 MCP 연결로 본다.
async function withClient(env, fn) {
  const server = createMcpServer({ knowledgeRepos: REPOS, knowledgeFetch: fakeGithub(FIXTURES()).fetchImpl, env });
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  await server.connect(serverT);
  const client = new Client({ name: "knowledge-gate-test", version: "0.0.0" });
  await client.connect(clientT);
  try {
    return await fn(client);
  } finally {
    await client.close();
    await server.close();
  }
}

describe("knowledge_resolve 노출 게이트 (RPL-357 공개 베타)", () => {
  beforeEach(() => clearGithubSnapshotCache());

  // (a) 베타 on: 목록에 없고, 직접 호출은 알 수 없는 도구로 거부된다.
  test("(a) 베타 on이면 tools/list에 knowledge_resolve가 없고, tools/call은 알 수 없는 도구 오류를 준다", async () => {
    await withClient({ OH_MY_AI_BETA_MODE: "1", ...PUBLIC_ALLOW }, async client => {
      const { tools } = await client.listTools();
      assert.deepEqual(tools.map(t => t.name).sort(), HARNESS_BETA);
      const res = await client.callTool(KNOWLEDGE_CALL);
      assert.equal(res.isError, true, "베타에서 knowledge_resolve 호출이 거부되지 않았다");
      assert.match(res.content[0].text, /알 수 없는 도구: knowledge_resolve/);
      assert.equal(JSON.stringify(res).includes("acme/docs-a"), false, "거부 응답에 레포 정보가 새었다");
    });
  });

  // (b) 베타 on + 플래그 on: 베타가 우선이므로 여전히 없다.
  test("(b) 베타 on + OHMYAI_KNOWLEDGE_TOOL=on이어도 knowledge_resolve는 없다(베타 목록 우선)", async () => {
    await withClient({ OH_MY_AI_BETA_MODE: "1", ...KNOWLEDGE_ON, ...PUBLIC_ALLOW }, async client => {
      const { tools } = await client.listTools();
      assert.equal(tools.some(t => t.name === "knowledge_resolve"), false, "베타에서 knowledge_resolve가 노출됐다");
      const res = await client.callTool(KNOWLEDGE_CALL);
      assert.equal(res.isError, true);
      assert.match(res.content[0].text, /알 수 없는 도구/);
    });
    assert.equal(names({ OH_MY_AI_BETA_MODE: "1", ...KNOWLEDGE_ON }).includes("knowledge_resolve"), false);
  });

  // (c) 비베타 + 플래그가 정확히 "on"이 아닌 값: 미등록 (fail-closed).
  test("(c) 비베타에서 플래그가 미설정·대소문자 다름·공백 포함이면 knowledge_resolve는 미등록이고 호출도 거부된다", async () => {
    const offValues = [undefined, "", "ON", "On", "true", "1", "yes", " on", "on "];
    for (const v of offValues) {
      const env = { ...PUBLIC_ALLOW, ...(v === undefined ? {} : { OHMYAI_KNOWLEDGE_TOOL: v }) };
      assert.equal(names(env).includes("knowledge_resolve"), false, `값 ${JSON.stringify(v)}에서 등록됐다`);
    }
    await withClient({ ...PUBLIC_ALLOW, OHMYAI_KNOWLEDGE_TOOL: "ON" }, async client => {
      const { tools } = await client.listTools();
      assert.equal(tools.some(t => t.name === "knowledge_resolve"), false, "tools/list에 노출됐다");
      const res = await client.callTool(KNOWLEDGE_CALL);
      assert.equal(res.isError, true, "미등록 도구 호출이 거부되지 않았다");
    });
  });

  // (d) 비베타 + "on": 등록되고 기존 동작(허용 목록·GitHub 읽기)이 그대로다.
  test("(d) 비베타 + OHMYAI_KNOWLEDGE_TOOL=on이면 등록되고 기존 knowledge_resolve 동작이 그대로다", async () => {
    assert.equal(names({ ...KNOWLEDGE_ON, ...PUBLIC_ALLOW }).includes("knowledge_resolve"), true);
    await withClient({ ...KNOWLEDGE_ON, OHMYAI_KNOWLEDGE_PUBLIC_ALLOWLIST: "acme/docs-a" }, async client => {
      const { tools } = await client.listTools();
      const listed = tools.find(t => t.name === "knowledge_resolve");
      assert.ok(listed, "tools/list에 knowledge_resolve가 없다");
      assert.equal(listed.annotations.readOnlyHint, true);
      const res = await client.callTool(KNOWLEDGE_CALL);
      assert.notEqual(res.isError, true);
      assert.equal(res.structuredContent.coverage["docs-a"].state, "ok");
    });
  });

  // (e) 베타 하네스 도구 3개 회귀 없음 (베타 목록은 하네스 3개뿐이다).
  test("(e) 베타 모드의 허용 목록은 하네스 도구 3개뿐이고 각 도구 호출이 동작한다", async () => {
    assert.deepEqual(names({ OH_MY_AI_BETA_MODE: "1" }), HARNESS_BETA);
    await withClient({ OH_MY_AI_BETA_MODE: "1" }, async client => {
      const ok = await client.callTool({ name: "harness_procedure", arguments: { procedure: "f1_report" } });
      assert.notEqual(ok.isError, true, "harness_procedure 호출이 실패했다");
      const route = await client.callTool({ name: "harness_route", arguments: { request: "개발 결과 보고해줘" } });
      assert.notEqual(route.isError, true, "harness_route 호출이 실패했다");
    });
  });
});
