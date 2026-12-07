// tech_hive_check_draft 도구 테스트 (node:test). 실제 HTTP 서버를 임시 포트(127.0.0.1:0)로 띄워 검사한다.
// 판정은 scripts/lib/tech-hive-publish-check.mjs 직접 호출 결과와 같아야 한다 (로직 복사 없음).
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { checkPublishDraft } from "../../scripts/lib/tech-hive-publish-check.mjs";
import { createHttpServer, MAX_BODY_BYTES } from "../src/http.mjs";
import { createTechHiveGate, runTechHiveCheck } from "../src/tools/tech-hive-check.mjs";
import { fileURLToPath } from "node:url";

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

// (f) 병적 입력: 닫는 태그 없는 "<table" 반복은 판정 라이브러리 정규식이 O(n²)로 돈다.
// 서버는 Worker 시간 제한으로 끊고, 그 동안 다른 요청(model_policy)은 응답해야 한다 (RPL-292 지적 사항).
describe("(f) 병적 입력은 시간 제한 안에 끊기고, 그동안 다른 요청은 응답한다", () => {
  const LIMIT_MS = 500;
  const TIMEOUT_TEXT = "검사 시간이 제한을 넘었습니다.";
  // 약 204KB (256KB 이하라서 413이 아니라 검사까지 간다).
  const PATHOLOGICAL = `${DRAFT_MARKER}${"<table".repeat(34000)}`;
  let slowServer;
  let slowUrl;

  async function postRpc(url, method, params, id = 1) {
    const res = await fetch(`${url}/mcp`, {
      method: "POST",
      headers: mcpHeaders,
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
    });
    return res.status === 202 ? null : res.json();
  }

  before(async () => {
    const env = { HOME: "/nonexistent-rpl292-home", XDG_CONFIG_HOME: "/nonexistent-rpl292-xdg" };
    slowServer = createHttpServer({ env, techHiveTimeoutMs: LIMIT_MS });
    await new Promise(resolve => slowServer.listen(0, "127.0.0.1", resolve));
    slowUrl = `http://127.0.0.1:${slowServer.address().port}`;
  });

  after(async () => {
    await new Promise(resolve => slowServer.close(resolve));
  });

  test("병적 입력은 제한 시간 안에 고정 문구의 isError로 끝나고, 동시 model_policy 요청은 먼저 응답한다", async () => {
    const t0 = Date.now();
    const techPromise = postRpc(slowUrl, "tools/call", { name: "tech_hive_check_draft", arguments: { draft: PATHOLOGICAL } }, 5)
      .then(body => ({ body, elapsedMs: Date.now() - t0 }));
    await new Promise(resolve => setTimeout(resolve, 50));
    const policyStart = Date.now();
    const policy = await postRpc(slowUrl, "tools/call", {
      name: "model_policy",
      arguments: { operation: "default", role: "review", runtime: "codex", risk: "high" },
    }, 6);
    const policyMs = Date.now() - policyStart;
    const tech = await techPromise;

    assert.equal(tech.body.result.isError, true, "시간 제한 안에 isError로 끝나지 않았다");
    assert.equal(tech.body.result.content[0].text, TIMEOUT_TEXT);
    assert.ok(tech.elapsedMs < LIMIT_MS + 3000, `검사가 ${tech.elapsedMs}ms 걸렸다 (제한 ${LIMIT_MS}ms)`);
    assert.ok(policy.result.structuredContent, "동시 model_policy 요청이 응답하지 않았다");
    assert.ok(policyMs < 1000, `동시 요청이 ${policyMs}ms 걸렸다 (이벤트 루프가 막힘)`);
  });

  test("시간 초과 응답과 로그에 본문 고유 문자열이 없다", async () => {
    const captured = [];
    const methods = ["log", "error", "warn", "info", "debug"];
    const originals = Object.fromEntries(methods.map(m => [m, console[m]]));
    for (const m of methods) console[m] = (...args) => captured.push(args.map(String).join(" "));
    let body;
    try {
      body = await postRpc(slowUrl, "tools/call", { name: "tech_hive_check_draft", arguments: { draft: PATHOLOGICAL } }, 7);
    } finally {
      for (const m of methods) console[m] = originals[m];
    }
    assert.equal(body.result.content[0].text, TIMEOUT_TEXT);
    assert.ok(!JSON.stringify(body).includes(DRAFT_MARKER), "시간 초과 응답에 본문이 있다");
    assert.ok(!captured.join("\n").includes(DRAFT_MARKER), "시간 초과 때 본문이 로그에 남았다");
  });
});

// (g)~(i) 동시 상한·메모리 상한 (RPL-292 2차). 상한은 createHttpServer 옵션으로 주입한다.
// 슬롯 누수 검사 전제: (g)(a)는 구현 전에 FAIL이어야 한다 (상한이 없으면 두 번째 요청이 기다렸다가 성공한다).
const BUSY_TEXT = "검사 요청이 많아 잠시 후 다시 시도해 주세요.";
const SLOW_TIMEOUT_TEXT = "검사 시간이 제한을 넘었습니다.";

async function postToolCall(url, args, id = 1) {
  const res = await fetch(`${url}/mcp`, {
    method: "POST",
    headers: mcpHeaders,
    body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "tech_hive_check_draft", arguments: args } }),
  });
  return (await res.json()).result;
}

const sleepMs = ms => new Promise(resolve => setTimeout(resolve, ms));

describe("(g) 동시 실행 상한 (기본 2, 대기열 없음)", () => {
  // 느린 입력: 짧은 시간 제한과 함께 써서 테스트 시간을 짧게 둔다.
  const PATHOLOGICAL_SLOW = `${DRAFT_MARKER}${"<table".repeat(34000)}`;
  const LIMIT_MS = 500;
  let gatedServer;
  let gatedUrl;

  before(async () => {
    gatedServer = createHttpServer({ env: { HOME: "/nonexistent-rpl292-home" }, techHiveTimeoutMs: LIMIT_MS, techHiveMaxConcurrent: 1 });
    await new Promise(resolve => gatedServer.listen(0, "127.0.0.1", resolve));
    gatedUrl = `http://127.0.0.1:${gatedServer.address().port}`;
  });

  after(async () => {
    await new Promise(resolve => gatedServer.close(resolve));
  });

  test("(a) 상한 1에서 느린 입력이 처리 중이면 두 번째 요청은 즉시 ToolBusyError 고정 문구로 거부된다", async () => {
    const slow = postToolCall(gatedUrl, { draft: PATHOLOGICAL_SLOW }, 8);
    await sleepMs(50);
    const t0 = Date.now();
    const second = await postToolCall(gatedUrl, { draft: DRAFT_PASS }, 9);
    const busyMs = Date.now() - t0;
    assert.equal(second.isError, true, "두 번째 요청이 거부되지 않았다");
    assert.equal(second.content[0].text, BUSY_TEXT);
    assert.ok(busyMs < LIMIT_MS / 2, `거부까지 ${busyMs}ms 걸렸다 (시간 제한 ${LIMIT_MS}ms, 대기하면 안 된다)`);
    const first = await slow;
    assert.equal(first.content[0].text, SLOW_TIMEOUT_TEXT);
  });

  test("(b) 시간 초과 뒤 슬롯이 돌아와 다음 정상 요청이 성공한다", async () => {
    const timedOut = await postToolCall(gatedUrl, { draft: PATHOLOGICAL_SLOW }, 10);
    assert.equal(timedOut.content[0].text, SLOW_TIMEOUT_TEXT);
    const next = await postToolCall(gatedUrl, { draft: DRAFT_PASS, original: ORIGINAL }, 11);
    assert.equal(next.isError, undefined, `슬롯이 새었다: ${next.content?.[0]?.text}`);
    assert.equal(next.structuredContent.verdict, "PASS");
  });

  test("(b) 정상 완료 뒤 슬롯이 돌아와 연속 정상 요청이 모두 성공한다", async () => {
    for (let i = 0; i < 3; i += 1) {
      const ok = await postToolCall(gatedUrl, { draft: DRAFT_PASS, original: ORIGINAL }, 20 + i);
      assert.equal(ok.isError, undefined, `${i + 1}번째 정상 요청이 실패했다: ${ok.content?.[0]?.text}`);
    }
  });
});

describe("(b) Worker 오류 뒤에도 슬롯이 돌아온다", () => {
  const THROWING_WORKER = fileURLToPath(new URL("./fixtures/throwing-worker.mjs", import.meta.url));


  test("상한 1에서 Worker가 오류로 끝나도 다음 요청은 거부가 아니라 실행으로 간다 (슬롯 누수 없음)", async () => {
    const gate = createTechHiveGate(1);
    for (let i = 0; i < 2; i += 1) {
      await assert.rejects(
        runTechHiveCheck({ draft: DRAFT_PASS }, { gate, workerPath: THROWING_WORKER }),
        { message: "검사 실행 실패" },
        `${i + 1}번째 실패 요청이 검사 실행 실패가 아니다`,
      );
      assert.equal(gate.active, 0, `${i + 1}번째 실패 뒤 슬롯이 남았다`);
    }
    const ok = await runTechHiveCheck({ draft: DRAFT_PASS, original: ORIGINAL }, { gate });
    assert.equal(ok.verdict, "PASS");
    assert.equal(gate.active, 0);
  });
});

describe("(h) Worker 실패 경로: 검사 실행 실패로 거부되고 프로세스는 계속 응답한다", () => {
  test("Worker가 오류로 끝나면 검사 실행 실패로 거부되고, 이후 정상 검사는 계속 된다", async () => {
    const THROWING_WORKER = fileURLToPath(new URL("./fixtures/throwing-worker.mjs", import.meta.url));
    await assert.rejects(
      runTechHiveCheck({ draft: DRAFT_PASS, original: ORIGINAL }, { workerPath: THROWING_WORKER }),
      { message: "검사 실행 실패" },
    );
    const after = await runTechHiveCheck({ draft: DRAFT_PASS, original: ORIGINAL });
    assert.equal(after.verdict, "PASS");
  });

  test("기본 메모리 한도에서 256KB 정상 본문은 통과한다", async () => {
    const paragraph = "응답 시간은 250ms 이하로 유지한다. 자세한 내용은 https://example.org/spec 을 본다.\n\n";
    const big = "# 결론\n\n" + paragraph.repeat(Math.floor((MAX_BODY_BYTES - 4096) / Buffer.byteLength(paragraph)));
    assert.ok(Buffer.byteLength(big) <= MAX_BODY_BYTES);
    const direct = checkPublishDraft(big, { original: big });
    const result = await runTechHiveCheck({ draft: big, original: big });
    assert.deepEqual(result, direct);
  });
});
