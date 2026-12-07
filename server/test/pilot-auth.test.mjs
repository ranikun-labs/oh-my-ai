// 시범 앞단 검사 (RPL-292): 고정 토큰, Host 허용 목록, 요청 한도, 조기 반환.
// 실제 HTTP 서버를 임시 포트(127.0.0.1:0)에 띄운다. node:http를 써서 Host·Authorization 헤더를 직접 지정한다.
// 토큰은 이 파일의 고정 테스트 값뿐이다. 실제 토큰은 어디에도 쓰지 않는다.
import assert from "node:assert/strict";
import http from "node:http";
import { after, before, describe, test } from "node:test";
import { createHttpServer } from "../src/http.mjs";

const TOKEN = "test-only-pilot-token-0123456789";
const WRONG_TOKEN = "test-only-pilot-token-WRONG";
const LIST_BODY = JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
const BASE_HEADERS = {
  "Content-Type": "application/json",
  Accept: "application/json, text/event-stream",
  "MCP-Protocol-Version": "2025-06-18",
};

/** node:http로 POST /mcp를 보낸다. 헤더·본문을 그대로 쓰고 상태·헤더·본문 문자열을 돌려준다. */
function send(port, { headers = {}, body = LIST_BODY } = {}) {
  return new Promise((resolve, reject) => {
    const payload = Buffer.from(body, "utf8");
    const req = http.request({
      host: "127.0.0.1",
      port,
      path: "/mcp",
      method: "POST",
      headers: { ...BASE_HEADERS, "Content-Length": payload.length, ...headers },
    }, res => {
      let text = "";
      res.on("data", chunk => { text += chunk; });
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, text }));
    });
    req.on("error", reject);
    req.end(payload);
  });
}

function listen(server) {
  return new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
}

function close(server) {
  return new Promise(resolve => server.close(resolve));
}

const bearer = token => ({ Authorization: `Bearer ${token}` });

describe("(a) 고정 토큰 인증 (pilotToken 설정 시)", () => {
  let server;
  let port;

  before(async () => {
    server = createHttpServer({ env: {}, pilotToken: TOKEN });
    await listen(server);
    port = server.address().port;
  });
  after(() => close(server));

  test("토큰 헤더가 없으면 401이고 WWW-Authenticate 헤더가 있다", async () => {
    const res = await send(port);
    assert.equal(res.status, 401);
    assert.equal(res.headers["www-authenticate"], 'Bearer realm="oh-my-ai"');
    const body = JSON.parse(res.text);
    assert.equal(body.jsonrpc, "2.0");
    assert.equal(body.error.code, -32001);
  });

  test("틀린 토큰이면 401", async () => {
    const res = await send(port, { headers: bearer(WRONG_TOKEN) });
    assert.equal(res.status, 401);
    assert.equal(res.headers["www-authenticate"], 'Bearer realm="oh-my-ai"');
  });

  test("다른 스킴(Basic)이면 토큰 값이 맞아도 401", async () => {
    const res = await send(port, { headers: { Authorization: `Basic ${Buffer.from(TOKEN).toString("base64")}` } });
    assert.equal(res.status, 401);
  });

  test("맞는 토큰이면 tools/list가 성공한다", async () => {
    const res = await send(port, { headers: bearer(TOKEN) });
    assert.equal(res.status, 200);
    const body = JSON.parse(res.text);
    assert.ok(Array.isArray(body.result.tools));
    assert.ok(body.result.tools.some(tool => tool.name === "model_policy"));
  });
});

describe("(b) 인증 실패 요청은 본문을 읽지 않고 한도 카운터를 쓰지 않는다", () => {
  let server;
  let port;

  before(async () => {
    server = createHttpServer({ env: {}, pilotToken: TOKEN });
    await listen(server);
    port = server.address().port;
  });
  after(() => close(server));

  test("잘못된 JSON 본문이어도 인증이 먼저라 400이 아니라 401이다 (본문 파싱 전 반환)", async () => {
    const res = await send(port, { body: "{not json", headers: {} });
    assert.equal(res.status, 401);
  });

  test("실패 요청 50건 뒤에도 정상 요청이 성공한다", async () => {
    for (let i = 0; i < 50; i += 1) {
      const res = await send(port, { headers: bearer(WRONG_TOKEN) });
      assert.equal(res.status, 401);
    }
    const ok = await send(port, { headers: bearer(TOKEN) });
    assert.equal(ok.status, 200);
  });
});

describe("(c) fail closed: 비-루프백 허용 호스트에 토큰이 없으면 생성 시 오류", () => {
  test("allowedHosts가 비-루프백이고 pilotToken이 없으면 생성할 때 던진다", () => {
    assert.throws(() => createHttpServer({ env: {}, allowedHosts: ["pilot.example.com"] }));
  });

  test("pilotToken이 빈 문자열이어도 던진다", () => {
    assert.throws(() => createHttpServer({ env: {}, allowedHosts: ["pilot.example.com"], pilotToken: "" }));
  });

  test("토큰이 빈 문자열이면 루프백 구성이어도 던진다 (잘못된 설정을 조용히 넘기지 않는다)", () => {
    assert.throws(() => createHttpServer({ env: {}, pilotToken: "" }));
  });

  test("토큰이 없고 루프백만 허용하면 생성된다 (로컬 개발 호환)", () => {
    assert.doesNotThrow(() => createHttpServer({ env: {} }));
  });
});

describe("(d) Host 허용 목록", () => {
  let server;
  let port;

  before(async () => {
    server = createHttpServer({ env: {}, pilotToken: TOKEN, allowedHosts: ["Pilot.Example.com"] });
    await listen(server);
    port = server.address().port;
  });
  after(() => close(server));

  test("허용 목록에 없는 Host는 403이다 (토큰이 맞아도)", async () => {
    const res = await send(port, { headers: { ...bearer(TOKEN), Host: "other.example.com" } });
    assert.equal(res.status, 403);
  });

  test("allowedHosts에 있는 호스트는 대소문자와 무관하게 통과한다 (포트는 무시)", async () => {
    const res = await send(port, { headers: { ...bearer(TOKEN), Host: "pilot.example.com:443" } });
    assert.equal(res.status, 200);
  });

  test("루프백 Host는 여전히 허용된다", async () => {
    const res = await send(port, { headers: { ...bearer(TOKEN), Host: "127.0.0.1" } });
    assert.equal(res.status, 200);
  });
});

describe("(e) 요청 한도 (HTTP 경로, IP당 20회)", () => {
  let server;
  let port;
  let nowMs = 1_000_000_000_000;

  before(async () => {
    server = createHttpServer({
      env: {}, pilotToken: TOKEN, requestLimit: { serverPerMinute: 30, ipPerMinute: 20, now: () => nowMs },
    });
    await listen(server);
    port = server.address().port;
  });
  after(() => close(server));

  test("같은 IP의 21번째 인증 요청은 429이고 Retry-After가 있다", async () => {
    for (let i = 0; i < 20; i += 1) {
      const res = await send(port, { headers: bearer(TOKEN) });
      assert.equal(res.status, 200, `요청 ${i + 1}`);
    }
    const res = await send(port, { headers: bearer(TOKEN) });
    assert.equal(res.status, 429);
    const retryAfter = Number(res.headers["retry-after"]);
    assert.ok(Number.isInteger(retryAfter) && retryAfter >= 1 && retryAfter <= 60, `Retry-After=${res.headers["retry-after"]}`);
  });

  test("창이 지나면 초기화된다 (시계 주입)", async () => {
    nowMs += 60_000;
    const res = await send(port, { headers: bearer(TOKEN) });
    assert.equal(res.status, 200);
  });
});

describe("(f) 토큰 값은 응답 본문·오류·헤더에 나오지 않는다", () => {
  let server;
  let port;

  before(async () => {
    server = createHttpServer({
      env: {}, pilotToken: TOKEN, requestLimit: { serverPerMinute: 1, ipPerMinute: 1 },
    });
    await listen(server);
    port = server.address().port;
  });
  after(() => close(server));

  test("401·429·200 응답 어디에도 토큰 값이 없다", async () => {
    const responses = [
      await send(port),
      await send(port, { headers: bearer(WRONG_TOKEN) }),
      await send(port, { headers: bearer(TOKEN) }), // 서버 전체 1회 소진
      await send(port, { headers: bearer(TOKEN) }), // 429
    ];
    assert.deepEqual(responses.map(r => r.status), [401, 401, 200, 429]);
    for (const res of responses) {
      assert.ok(!res.text.includes(TOKEN), "응답 본문에 토큰이 있다");
      assert.ok(!JSON.stringify(res.headers).includes(TOKEN), "응답 헤더에 토큰이 있다");
    }
  });
});
