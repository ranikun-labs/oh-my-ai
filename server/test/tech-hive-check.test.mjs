// tech_hive_check_draft 도구 테스트 (node:test). 실제 HTTP 서버를 임시 포트(127.0.0.1:0)로 띄워 검사한다.
// 판정은 scripts/lib/tech-hive-publish-check.mjs 직접 호출 결과와 같아야 한다 (로직 복사 없음).
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { checkPublishDraft } from "../../scripts/lib/tech-hive-publish-check.mjs";
import { createHttpServer, MAX_BODY_BYTES } from "../src/http.mjs";

const mcpHeaders = { "Content-Type": "application/json", Accept: "application/json, text/event-stream", "MCP-Protocol-Version": "2025-06-18" };

// 본문 누출 검사용 고유 문자열. 로그에 한 번이라도 나오면 실패해야 한다.
const DRAFT_MARKER = "초안고유문자열RPL292DRAFT";
const ORIGINAL_MARKER = "원본고유문자열RPL292ORIG";

// 원본: 제목, 수치, 원문 URL, 표, 본문 문장을 모두 가진다.
const ORIGINAL = [
  "# 결론",
  "",
  "## 근거",
  "",
  "응답 시간은 250ms 이하로 유지한다. 자세한 내용은 https://example.org/spec 을 본다.",
  "",
  "| 항목 | 값 |",
  "| --- | --- |",
  "| 지연 | 250ms |",
  "",
  ORIGINAL_MARKER,
  "",
].join("\n");

// PASS 초안: 원본과 같다.
const DRAFT_PASS = `${ORIGINAL}\n${DRAFT_MARKER}\n`;
// BLOCK 초안: 수치 250ms가 빠졌다 (원본 문장과 표의 값이 사라짐).
const DRAFT_BLOCK = DRAFT_PASS.replace(/250ms/g, "300ms");

let httpServer;
let baseUrl;

async function rpc(method, params, id = 1) {
  const res = await fetch(`${baseUrl}/mcp`, {
    method: "POST",
    headers: mcpHeaders,
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });
  return { status: res.status, body: res.status === 202 ? null : await res.json() };
}

async function callTechHive(args) {
  const out = await rpc("tools/call", { name: "tech_hive_check_draft", arguments: args }, 3);
  return out.body.result;
}

before(async () => {
  httpServer = createHttpServer({});
  await new Promise(resolve => httpServer.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${httpServer.address().port}`;
});

after(async () => {
  await new Promise(resolve => httpServer.close(resolve));
});

describe("(a) 도구 결과 = checkPublishDraft 직접 호출 결과", () => {
  test("PASS 사례: 원본과 같은 초안은 도구와 직접 호출이 같은 판정을 낸다", async () => {
    const direct = checkPublishDraft(DRAFT_PASS, { original: ORIGINAL });
    const result = await callTechHive({ draft: DRAFT_PASS, original: ORIGINAL });
    assert.equal(direct.verdict, "PASS");
    assert.equal(result.isError, undefined);
    assert.deepEqual(result.structuredContent, direct);
  });

  test("BLOCK 사례: 원본 수치 누락은 도구와 직접 호출이 같은 판정을 낸다", async () => {
    const direct = checkPublishDraft(DRAFT_BLOCK, { original: ORIGINAL });
    const result = await callTechHive({ draft: DRAFT_BLOCK, original: ORIGINAL });
    assert.equal(direct.verdict, "BLOCK");
    assert.ok(direct.missing.some(item => item.kind === "number" && item.label === "250ms"), "250ms 누락이 잡히지 않았다");
    assert.deepEqual(result.structuredContent, direct);
  });

  test("original을 생략하면 기본 기준만 검사하고 NOT_RUN 요약을 낸다", async () => {
    const direct = checkPublishDraft(DRAFT_PASS);
    const result = await callTechHive({ draft: DRAFT_PASS });
    assert.deepEqual(result.structuredContent, direct);
    assert.equal(result.structuredContent.compared_against_original, false);
    assert.match(result.content[0].text, /NOT_RUN/);
  });
});

describe("(b) 입력 오류는 isError", () => {
  const cases = [
    ["draft 누락", { original: ORIGINAL }],
    ["draft가 비문자열", { draft: 123 }],
    ["draft가 빈 문자열", { draft: "" }],
    ["original이 비문자열", { draft: DRAFT_PASS, original: ["x"] }],
    ["알 수 없는 필드", { draft: DRAFT_PASS, extra: "x" }],
  ];
  for (const [label, args] of cases) {
    test(label, async () => {
      const result = await callTechHive(args);
      assert.equal(result.isError, true);
      assert.match(result.content[0].text, /^입력이 계약\(tool_schema_version 1\)과 맞지 않습니다: /);
      // 오류 메시지에 초안 본문을 되돌려 쓰지 않는다.
      assert.ok(!result.content[0].text.includes(DRAFT_MARKER));
    });
  }
});

describe("(c) 본문은 로그에 남지 않는다", () => {
  test("console.log·error·warn·info와 stdout·stderr 쓰기에 본문 고유 문자열이 없다", async () => {
    const captured = [];
    const methods = ["log", "error", "warn", "info", "debug"];
    const originals = Object.fromEntries(methods.map(m => [m, console[m]]));
    const origOut = process.stdout.write;
    const origErr = process.stderr.write;
    for (const m of methods) console[m] = (...args) => captured.push(args.map(String).join(" "));
    process.stdout.write = chunk => { captured.push(String(chunk)); return true; };
    process.stderr.write = chunk => { captured.push(String(chunk)); return true; };
    try {
      await callTechHive({ draft: DRAFT_BLOCK, original: ORIGINAL });
      await callTechHive({ draft: DRAFT_PASS, original: ORIGINAL });
      await callTechHive({ draft: DRAFT_PASS });
      await callTechHive({ draft: "" });
    } finally {
      for (const m of methods) console[m] = originals[m];
      process.stdout.write = origOut;
      process.stderr.write = origErr;
    }
    const logged = captured.join("\n");
    assert.ok(!logged.includes(DRAFT_MARKER), "초안 본문이 로그에 남았다");
    assert.ok(!logged.includes(ORIGINAL_MARKER), "원본 본문이 로그에 남았다");
  });
});

describe("(d) tools/list에 두 도구가 보이고 읽기 전용이다", () => {
  test("tech_hive_check_draft와 model_policy 모두 readOnlyHint true", async () => {
    const out = await rpc("tools/list", {}, 2);
    const tools = out.body.result.tools;
    const tech = tools.find(t => t.name === "tech_hive_check_draft");
    const policy = tools.find(t => t.name === "model_policy");
    assert.ok(tech, "tech_hive_check_draft 도구가 없다");
    assert.ok(policy, "model_policy 도구가 없다");
    assert.equal(tech.annotations.readOnlyHint, true);
    assert.equal(policy.annotations.readOnlyHint, true);
    assert.deepEqual(tech.inputSchema.required, ["draft"]);
    assert.ok(tech.outputSchema.required.includes("verdict"));
  });
});

describe("(e) 256KB를 넘는 본문은 413", () => {
  test("요청 본문이 256KB를 넘으면 413", async () => {
    const huge = "가".repeat(Math.ceil((MAX_BODY_BYTES + 1024) / 3));
    const body = JSON.stringify({
      jsonrpc: "2.0", id: 4, method: "tools/call",
      params: { name: "tech_hive_check_draft", arguments: { draft: huge } },
    });
    assert.ok(Buffer.byteLength(body) > MAX_BODY_BYTES);
    const res = await fetch(`${baseUrl}/mcp`, { method: "POST", headers: mcpHeaders, body });
    assert.equal(res.status, 413);
  });
});
