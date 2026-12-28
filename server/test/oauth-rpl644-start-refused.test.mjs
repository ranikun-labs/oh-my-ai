// 해제 시작 거부 화면 시험 (RPL-644). 최상위 이동이고 HTML을 받을 수 있을 때만 안내 HTML을 내고, 그 밖의 요청은 JSON을 그대로 낸다.
// 가짜 저장소만 쓴다. AWS와 Identity를 호출하지 않는다.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { describe, test } from "node:test";
import { BIND_COOKIE_NAME, newBindSecret } from "../oauth/bind.mjs";
import { createDisconnectConsume, createDisconnectStart } from "../oauth/disconnect-flow.mjs";
import { createOAuthLambdaHandler } from "../oauth/lambda-entry.mjs";
import { buildStartRefusedHtml, startRefusedHtmlResponse, wantsHtmlNavigation } from "../oauth/disconnect-page.mjs";
import { StorageUnavailableError } from "../oauth/dynamo-adapter.mjs";

class PutCommand { constructor(input) { this.input = input; } }
class GetCommand { constructor(input) { this.input = input; } }
class DeleteCommand { constructor(input) { this.input = input; } }
const cmds = { PutCommand, GetCommand, UpdateCommand: class {}, DeleteCommand };
const RETURN_URL = "https://fe.example.test/oauth/disconnect";
const NAV = { "sec-fetch-mode": "navigate", "sec-fetch-dest": "document", accept: "text/html,application/xhtml+xml" };
const JSON_UNAVAILABLE = { error: "DisconnectUnavailable", error_description: "연결 해제를 처리할 수 없다. 잠시 후 다시 시도한다." };
const NOW = 1_800_000_000;

// 저장소를 건드리지 않는 시작 핸들러. 복귀 주소를 null로 주면 시작이 거부(503)된다.
function startWith(returnUrl) {
  let writes = 0;
  const client = { send: async () => { writes += 1; } };
  const handler = createDisconnectStart({ clientId: "test-only-client", client, commands: cmds, tableName: "test-only-table", now: () => NOW, returnUrl });
  return { handler, writes: () => writes };
}

describe("wantsHtmlNavigation: 최상위 이동과 Accept로만 판정", () => {
  test("navigate·document·text/html이면 true", () => {
    assert.equal(wantsHtmlNavigation(NAV), true);
  });
  test("fetch(cors)나 iframe, Accept에 text/html이 없으면 false", () => {
    assert.equal(wantsHtmlNavigation({ ...NAV, "sec-fetch-mode": "cors" }), false);
    assert.equal(wantsHtmlNavigation({ ...NAV, "sec-fetch-dest": "iframe" }), false);
    assert.equal(wantsHtmlNavigation({ ...NAV, accept: "application/json" }), false);
  });
  test("Sec-Fetch 헤더가 없으면 false(JSON을 그대로 준다)", () => {
    assert.equal(wantsHtmlNavigation({ accept: "text/html" }), false);
    assert.equal(wantsHtmlNavigation(undefined), false);
  });
});

describe("/disconnect/start 거부(503)", () => {
  test("최상위 이동이면 같은 503으로 한국어 안내 HTML을 낸다", async () => {
    const { handler } = startWith(null);
    const r = await handler({ method: "GET", query: "?clientId=test-only-client&disconnectKey=k", headers: NAV });
    assert.equal(r.statusCode, 503);
    assert.equal(r.headers["content-type"], "text/html; charset=utf-8");
    assert.match(r.body, /<h1>연결을 해제하지 못했어요<\/h1>/);
    assert.match(r.body, /아직 연결이 남아 있을 수 있어요\./);
    assert.doesNotMatch(r.body, /DisconnectUnavailable/);
    assert.deepEqual(r.cookies, []);
  });

  test("HTML 응답에는 스크립트가 없고 보안 헤더가 있다", async () => {
    const r = startRefusedHtmlResponse({ returnUrl: RETURN_URL });
    assert.doesNotMatch(r.body, /<script/i);
    assert.match(r.body, /<meta name="viewport"/);
    assert.equal(r.headers["cache-control"], "no-store");
    assert.equal(r.headers["referrer-policy"], "no-referrer");
    assert.equal(r.headers["x-content-type-options"], "nosniff");
    const csp = r.headers["content-security-policy"];
    assert.match(csp, /script-src 'none'/);
    assert.match(csp, /frame-ancestors 'none'/);
    assert.doesNotMatch(csp, /'unsafe-inline'/);
  });

  test("복귀 주소가 있으면 그 주소로 가는 링크만 두고, 쿼리·fragment는 붙이지 않는다", () => {
    const body = buildStartRefusedHtml({ returnUrl: RETURN_URL });
    assert.match(body, /<a href="https:\/\/fe\.example\.test\/oauth\/disconnect">연결 관리로 돌아가기<\/a>/);
    assert.doesNotMatch(body, /#/);
  });

  test("복귀 주소가 없거나 쿼리·fragment가 있으면 링크만 뺀다", () => {
    for (const returnUrl of [undefined, "", "https://fe.example.test/x?y=1", "https://fe.example.test/x#z"]) {
      const body = buildStartRefusedHtml({ returnUrl });
      assert.doesNotMatch(body, /<a /, `링크가 있으면 안 된다: ${returnUrl}`);
      assert.match(body, /<h1>연결을 해제하지 못했어요<\/h1>/);
    }
  });

  test("복귀 주소의 특수문자는 속성에서 이스케이프된다", () => {
    const body = buildStartRefusedHtml({ returnUrl: 'https://fe.example.test/a"b<c>&d' });
    assert.match(body, /href="https:\/\/fe\.example\.test\/a&quot;b&lt;c&gt;&amp;d"/);
    assert.doesNotMatch(body, /href="[^"]*"b/);
  });

  test("요청 값은 HTML에 들어가지 않는다", async () => {
    const { handler } = startWith(null);
    const evil = "<img src=x onerror=alert(1)>";
    const r = await handler({
      method: "GET",
      query: `?clientId=${encodeURIComponent(evil)}&disconnectKey=${encodeURIComponent(evil)}`,
      headers: { ...NAV, "x-probe": evil, referer: evil },
    });
    assert.equal(r.statusCode, 503);
    assert.doesNotMatch(r.body, /onerror|<img/);
  });

  test("최상위 이동이 아니면 기존 JSON을 그대로 낸다(fetch, Accept 없음)", async () => {
    for (const headers of [{}, { ...NAV, "sec-fetch-mode": "cors" }, { ...NAV, accept: "application/json" }]) {
      const { handler } = startWith(null);
      const r = await handler({ method: "GET", query: "", headers });
      assert.equal(r.statusCode, 503);
      assert.equal(r.headers["content-type"], "application/json");
      assert.deepEqual(JSON.parse(r.body), JSON_UNAVAILABLE);
    }
  });

  test("기능 OFF(시작 핸들러 없음)도 최상위 이동이면 HTML, 아니면 JSON을 낸다", async () => {
    const handler = createOAuthLambdaHandler({
      service: { callback() {} },
      issuer: "https://auth.example.test",
      resourceId: "https://mcp.example.test/mcp",
      disconnectReturnUrl: RETURN_URL,
    });
    const nav = await handler({ requestContext: { http: { method: "GET" } }, rawPath: "/disconnect/start", rawQueryString: "clientId=x&disconnectKey=y", headers: NAV, cookies: [] });
    assert.equal(nav.statusCode, 503);
    assert.equal(nav.headers["content-type"], "text/html; charset=utf-8");
    assert.match(nav.body, /연결 관리로 돌아가기/);
    assert.equal(nav.isBase64Encoded, false);

    const api = await handler({ requestContext: { http: { method: "GET" } }, rawPath: "/disconnect/start", rawQueryString: "", headers: {}, cookies: [] });
    assert.equal(api.statusCode, 503);
    assert.equal(api.headers["content-type"], "application/json");
    assert.deepEqual(JSON.parse(api.body), { error: "DisconnectUnavailable", error_description: "연결 해제 시작이 아직 열려 있지 않다." });
  });

  test("소비 경로의 503은 최상위 이동 헤더가 있어도 JSON이다(다른 해제 경로 불변)", async () => {
    const unavailableStore = { send: async () => { throw new StorageUnavailableError("down"); } };
    const consume = createDisconnectConsume({
      client: unavailableStore,
      commands: cmds,
      tableName: "test-only-table",
      handoff: { consume: async () => ({ ok: false }) },
      service: { consume: async () => ({}) },
      accountAllowed: () => true,
      now: () => NOW,
      log: () => {},
    });
    const cookie = `${BIND_COOKIE_NAME}=${newBindSecret()}`;
    const r = await consume({
      method: "POST",
      body: JSON.stringify({ nonce: "A".repeat(43), interactionUid: crypto.randomBytes(32).toString("base64url") }),
      headers: { ...NAV, cookie },
    });
    assert.equal(r.statusCode, 503);
    assert.equal(r.headers["content-type"], "application/json");
    assert.deepEqual(JSON.parse(r.body), JSON_UNAVAILABLE);
  });
});
