// RPL-605: Claude와 ChatGPT가 공식 주소를 client_id로 보내는 연결. 발효 전이며 기본 꺼짐이다.
// 실제 oidc-provider와 조립 경로를 돌린다. 저장소·Parameter·Identity는 가짜다(AWS를 호출하지 않는다).
// 모든 시험은 외부 연결을 막고 시도 횟수를 센다. 하나라도 있으면 실패한다(로그인·토큰·해제는 외부 문서를 가져오지 않는다).
import assert from "node:assert/strict";
import crypto from "node:crypto";
import net from "node:net";
import { after, before, describe, test } from "node:test";
import { assembleOAuthLambda, loginDepsFromEnv, readOAuthEnv } from "../oauth/assemble.mjs";
import { BIND_COOKIE_NAME, bindingHash } from "../oauth/bind.mjs";
import { checkClient, compareDocument, EXIT, MAX_BYTES, runCheck } from "../deploy/scripts/official-client-check.mjs";
import { sha256Hex } from "../oauth/dynamo-adapter.mjs";
import { createDisconnectHandoffConsumer, DISCONNECT_PURPOSE, LOGIN_BRIDGE_PURPOSE } from "../oauth/identity-bridge.mjs";
import { CHATGPT_CALLBACK_URI, CLAUDE_CALLBACK_URI, isOfficialClientId, OFFICIAL_CLIENTS } from "../oauth/official-clients.mjs";
import { resetRefusalWindowForTest } from "../oauth/refusal-log.mjs";
import { createRuntimeVerifier } from "../oauth/runtime-verifier.mjs";
import { commands, createFakeDynamo } from "./oauth/fake-dynamo.mjs";

const SWITCH = "OAUTH_OFFICIAL_CLIENT_IDS";
const ISSUER = "https://auth.example.test";
const RESOURCE = "https://mcp.example.test/mcp";
const LOGIN = "https://identity.example.test/login";
const ACCOUNT = "acct-official-1";
const [TOKEN, STATUS, CONSENT, HANDOFF] = ["oc-token", "oc-status", "oc-consent", "oc-handoff"];
const MCP = "mcp:read";
const WIDE = "documents:create documents:read mcp:read";
const CLAUDE = { id: "https://claude.ai/oauth/mcp-oauth-client-metadata", cb: CLAUDE_CALLBACK_URI };
const CHATGPT = { id: "https://chatgpt.com/oauth/client.json", cb: CHATGPT_CALLBACK_URI };
const OLD_CLAUDE = { id: "devai-claude", cb: CLAUDE_CALLBACK_URI };
const OLD_CHATGPT = { id: "devai-chatgpt", cb: CHATGPT_CALLBACK_URI };
const START = Math.floor(Date.now() / 1000);
const baseEnv = {
  OAUTH_ISSUER: ISSUER, OAUTH_RESOURCE_ID: RESOURCE, OAUTH_CLIENT_ID: OLD_CLAUDE.id, OAUTH_CHATGPT_CLIENT_ID: OLD_CHATGPT.id, OAUTH_TOKEN_TABLE: TOKEN,
  OAUTH_ACCOUNT_STATUS_TABLE: STATUS, OAUTH_CONSENT_TABLE: CONSENT, OAUTH_PROVIDER_JWK_PARAM: "jwk", OAUTH_COOKIE_KEYS_PARAM: "cookie",
  OAUTH_CONSENT_PATH: "/oauth-consent", OAUTH_IDENTITY_LOGIN_URL: LOGIN, OAUTH_HANDOFF_TABLE: HANDOFF,
  OAUTH_DISCONNECT_ENABLED: "true", OAUTH_DISCONNECT_ALLOWED_ACCOUNT_HASHES: "all", OAUTH_ORIGIN: ISSUER, OAUTH_DISCONNECT_RETURN_URL: "https://fe.example.test/disconnect",
};
const ON = { [SWITCH]: "on" };
const DOCS = { OAUTH_DOCUMENT_SCOPES: "on", OAUTH_DOCUMENT_SCOPES_SINCE: String(START) };
const pathOf = (loc) => { const u = new URL(loc, ISSUER); return `${u.pathname}${u.search}`; };
const paramOf = (loc, name) => { try { return new URL(loc).searchParams.get(name); } catch { return null; } };

let outbound = 0;
const original = { fetch: globalThis.fetch, connect: net.Socket.prototype.connect };
before(() => {
  globalThis.fetch = async () => { outbound += 1; throw new Error("외부 요청 금지"); };
  net.Socket.prototype.connect = function blocked() { outbound += 1; throw new Error("외부 연결 금지"); };
});
after(() => {
  globalThis.fetch = original.fetch;
  net.Socket.prototype.connect = original.connect;
  assert.equal(outbound, 0, "외부 요청이 있었다");
});

/** 한 저장소를 여러 설정의 서버가 함께 쓴다. 스위치를 바꿔 다시 배포한 상황을 그대로 만든다. */
async function world() {
  const ddb = createFakeDynamo({ schemas: { [TOKEN]: ["pk"], [STATUS]: ["accountId"], [CONSENT]: ["pk"], [HANDOFF]: ["nonceHash"] } });
  ddb.rawPut(STATUS, { accountId: ACCOUNT, accountStatus: "ACTIVE", devAiAccess: "GRANTED" });
  const { privateKey } = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
  const values = {
    jwk: JSON.stringify({ ...privateKey.export({ format: "jwk" }), kid: "oc", alg: "ES256", use: "sig" }),
    cookie: JSON.stringify([crypto.randomBytes(32).toString("base64url")]),
  };
  const w = { ddb, shift: 0 };
  const { client } = ddb;
  const now = () => Math.floor(Date.now() / 1000) + w.shift;
  const nowMs = () => Date.now() + w.shift * 1000;
  const syncState = () => "synced";
  w.server = async (extra = {}) => {
    const env = { ...baseEnv, ...extra };
    const { handler } = await assembleOAuthLambda(env, {
      getParameter: async (n) => values[n], dynamoClient: client, commands, syncState, now, nowMs,
      disconnectHandoff: createDisconnectHandoffConsumer({ client, commands, tableName: HANDOFF, now }),
      ...loginDepsFromEnv(env, { client, commands, now, nowMs, syncState }),
    });
    return handler;
  };
  const send = (handler, { method = "GET", path, query = "", headers = {}, body = "", cookies = [] }) => handler({
    rawPath: path, rawQueryString: query, headers, body, isBase64Encoded: false, cookies, requestContext: { http: { method, sourceIp: "203.0.113.40" } },
  });
  w.authorize = async (handler, app, extra = {}) => {
    const verifier = crypto.randomBytes(32).toString("base64url");
    const params = { client_id: app.id, response_type: "code", redirect_uri: app.cb, scope: MCP, resource: RESOURCE, state: "s",
      code_challenge: crypto.createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256", ...extra };
    const query = new URLSearchParams(Object.entries(params).filter(([, v]) => v !== undefined)).toString();
    return { res: await send(handler, { path: "/authorize", query }), verifier };
  };
  w.token = async (handler, app, form) => {
    const res = await send(handler, { method: "POST", path: "/token", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ client_id: app.id, ...form }).toString() });
    return { status: res.statusCode, body: JSON.parse(res.body) };
  };
  w.refresh = (handler, app, token) => w.token(handler, app, { grant_type: "refresh_token", refresh_token: token });
  w.verify = async (raw, extra = {}) => (await createRuntimeVerifier({ ...baseEnv, ...extra }, { loadSdk: async () => ({ client, commands }), now }))(raw);
  /** 앱의 연결 시작 → 이용자 허용 → 앱에 돌아온 code까지. */
  w.code = async (handler, app, scope = MCP) => {
    w.shift += 11; // 동의 변경 판정의 10초 여유를 지난 뒤 시작한다
    const jar = new Map();
    const keep = (res) => { for (const c of res.cookies ?? []) { const [pair] = c.split(";"); const i = pair.indexOf("="); jar.set(pair.slice(0, i), pair.slice(i + 1)); } return res; };
    const call = async (loc) => { const [path, query] = pathOf(loc).split("?"); return keep(await send(handler, { path, query, cookies: [...jar].map(([k, v]) => `${k}=${v}`) })); };
    const { res, verifier } = await w.authorize(handler, app, { scope });
    keep(res);
    const start = res.headers.location ?? "";
    assert.match(start, /\/oauth-consent\//, `연결이 시작돼야 한다: ${res.statusCode} ${start}`);
    const screen = await call(start);
    const shown = screen.headers.location ?? "";
    assert.ok(shown.startsWith(LOGIN), `로그인 화면으로 가야 한다: ${screen.statusCode}`);
    assert.equal(paramOf(shown, "clientId"), app.id, "화면에 client_id가 글자 그대로 전달된다");
    const uid = pathOf(start).split("/").pop();
    const nonce = crypto.randomBytes(32).toString("base64url");
    ddb.rawPut(HANDOFF, { nonceHash: sha256Hex(nonce), accountId: ACCOUNT, clientId: app.id, bindingHash: bindingHash(jar.get(BIND_COOKIE_NAME), uid),
      createdAt: now() - 1, expiresAt: now() + 60, purpose: LOGIN_BRIDGE_PURPOSE, scope: paramOf(shown, "scope"), consentedAt: now() - 1 });
    let r = await call(`/oauth/login/callback?nonce=${nonce}`);
    for (let i = 0; i < 4 && r.headers?.location && !r.headers.location.startsWith(app.cb); i += 1) r = await call(r.headers.location);
    const code = paramOf(r.headers?.location, "code");
    assert.ok(code, `연결이 끝나야 한다: ${r.statusCode} ${r.headers?.location}`);
    assert.equal(paramOf(r.headers.location, "iss"), ISSUER);
    return { grant_type: "authorization_code", code, code_verifier: verifier, redirect_uri: app.cb };
  };
  w.connect = async (handler, app, scope) => {
    const r = await w.token(handler, app, await w.code(handler, app, scope));
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.ok(r.body.refresh_token);
    return r.body;
  };
  /** 이용자가 화면에서 이 앱의 연결 해제를 눌렀다. */
  w.disconnect = async (handler, app) => {
    w.shift += 1;
    const key = "disconnect-key-1";
    const started = await send(handler, { path: "/disconnect/start", query: new URLSearchParams({ clientId: app.id, disconnectKey: key }).toString() });
    if (started.statusCode !== 303) return { status: started.statusCode };
    const f = new URLSearchParams(new URL(started.headers.location).hash.slice(1));
    const nonce = crypto.randomBytes(32).toString("base64url");
    ddb.rawPut(HANDOFF, { nonceHash: sha256Hex(nonce), accountId: ACCOUNT, clientId: app.id, bindingHash: f.get("bindingHash"), disconnectKey: key,
      createdAt: now(), expiresAt: now() + 60, purpose: DISCONNECT_PURPOSE });
    const res = await send(handler, { method: "POST", path: "/disconnect/consume", headers: { origin: ISSUER, "content-type": "application/json" },
      body: JSON.stringify({ nonce, interactionUid: f.get("interactionUid") }), cookies: started.cookies.map((c) => c.split(";")[0]) });
    return { status: res.statusCode, body: JSON.parse(res.body) };
  };
  w.metadata = async (handler) => JSON.parse((await send(handler, { path: "/.well-known/oauth-authorization-server" })).body);
  return w;
}

describe("스위치", () => {
  test("켜면 CIMD 지원을 알리고 토큰 인증 방식은 none 하나다. 그 밖의 메타데이터는 꺼짐과 같다", async () => {
    const w = await world();
    const off = await w.metadata(await w.server());
    const on = await w.metadata(await w.server(ON));
    assert.equal(on.client_id_metadata_document_supported, true);
    assert.deepEqual(on.token_endpoint_auth_methods_supported, ["none"]);
    assert.equal(on.authorization_response_iss_parameter_supported, true);
    assert.deepEqual(on.code_challenge_methods_supported, ["S256"]);
    assert.deepEqual([...on.grant_types_supported].sort(), ["authorization_code", "refresh_token"]);
    assert.equal(on.registration_endpoint, undefined);
    assert.equal("client_id_metadata_document_supported" in off, false);
    assert.ok(off.token_endpoint_auth_methods_supported.length > 1, "꺼짐의 광고는 지금과 같다");
    const drop = ({ client_id_metadata_document_supported: _a, token_endpoint_auth_methods_supported: _b, token_endpoint_auth_signing_alg_values_supported: _c, ...rest }) => rest;
    assert.deepEqual(drop(on), drop(off));
  });

  for (const value of [undefined, "", "off", "ON", "On", " on", "on ", "true", "1"]) {
    test(`${JSON.stringify(value)}: 꺼짐이고 두 주소는 등록되지 않은 클라이언트다`, async () => {
      const w = await world();
      const handler = await w.server(value === undefined ? {} : { [SWITCH]: value });
      assert.equal((await w.metadata(handler)).client_id_metadata_document_supported, undefined);
      for (const app of [CLAUDE, CHATGPT]) {
        const { res } = await w.authorize(handler, app);
        assert.equal(res.statusCode, 400);
        assert.equal(res.headers.location, undefined);
      }
    });
  }

  test("켰는데 기존 식별자가 공식 주소와 같으면 설정 오류로 닫는다", () => {
    assert.equal(readOAuthEnv({ ...baseEnv, ...ON, OAUTH_CLIENT_ID: CLAUDE.id }), null);
    assert.equal(readOAuthEnv({ ...baseEnv, ...ON }).officialClients, true);
    assert.equal(readOAuthEnv(baseEnv).officialClients, false);
  });
});

describe("켜짐: 공식 주소 연결", () => {
  for (const [name, app] of [["Claude", CLAUDE], ["ChatGPT", CHATGPT]]) {
    test(`${name}: 연결, 확인, 갱신이 된다`, async () => {
      const w = await world();
      const on = await w.server(ON);
      const t = await w.connect(on, app);
      const seen = await w.verify(t.access_token);
      assert.deepEqual([seen.ok, seen.clientId, seen.scope], [true, app.id, MCP]);
      const next = await w.refresh(on, app, t.refresh_token);
      assert.equal(next.status, 200, JSON.stringify(next.body));
    });
  }

  test("기존 고정 식별자의 연결과 갱신은 켜도 그대로다", async () => {
    const w = await world();
    const [off, on] = [await w.server(), await w.server(ON)];
    for (const app of [OLD_CLAUDE, OLD_CHATGPT]) {
      const t = await w.connect(off, app);
      assert.equal((await w.refresh(on, app, t.refresh_token)).status, 200);
      await w.connect(on, app);
    }
  });

  test("목록에 없는 주소는 모두 거부한다", async () => {
    const w = await world();
    const on = await w.server(ON);
    for (const id of [
      "https://example.test/client.json", "https://chatgpt.com/oauth/client.json/", "https://ChatGPT.com/oauth/client.json", "https://chatgpt.com/oauth/Client.json",
      "https://chatgpt.com/oauth/client.json?a=1", "https://chatgpt.com/oauth/client.json#a", "https://chatgpt.com:443/oauth/client.json", "https://chatgpt.com:8443/oauth/client.json",
      "https://chatgpt.com/oauth/client%2Ejson", "https%3A%2F%2Fchatgpt.com%2Foauth%2Fclient.json", "https://a.chatgpt.com/oauth/client.json", "http://chatgpt.com/oauth/client.json",
      "https://user@chatgpt.com/oauth/client.json", "https://chatgpt.com/oauth/../oauth/client.json", " https://chatgpt.com/oauth/client.json", "https://chatgpt.com/oauth/client.json\n",
      "https://claude.ai/oauth/mcp-oauth-client-metadata/confidential_client", "https://claude.ai/oauth/mcp-oauth-client-metadata/", "https://claude.ai",
    ]) {
      assert.equal(isOfficialClientId(id), false, id);
      for (const cb of [CLAUDE_CALLBACK_URI, CHATGPT_CALLBACK_URI]) {
        const { res } = await w.authorize(on, { id, cb });
        assert.deepEqual([res.statusCode, res.headers.location], [400, undefined], id);
      }
      const token = await w.refresh(on, { id }, "x");
      assert.equal(token.body.error, "invalid_client", id);
      assert.equal((await w.disconnect(on, { id })).status, 400, id);
    }
  });

  test("앱마다 자기 redirect_uri만 되고, PKCE S256이 없으면 거부한다", async () => {
    const w = await world();
    const on = await w.server(ON);
    for (const [app, cb] of [[CLAUDE, CHATGPT_CALLBACK_URI], [CHATGPT, CLAUDE_CALLBACK_URI], [CLAUDE, `${CLAUDE_CALLBACK_URI}/`], [CHATGPT, `${CHATGPT_CALLBACK_URI}?a=1`], [CLAUDE, "http://127.0.0.1/callback"]]) {
      const { res } = await w.authorize(on, { id: app.id, cb });
      assert.deepEqual([res.statusCode, res.headers.location], [400, undefined], cb);
    }
    for (const app of [CLAUDE, CHATGPT]) {
      for (const extra of [{ code_challenge: undefined, code_challenge_method: undefined }, { code_challenge_method: "plain" }]) {
        const { res } = await w.authorize(on, app, extra);
        assert.equal(paramOf(res.headers.location, "error"), "invalid_request");
        assert.equal(paramOf(res.headers.location, "code"), null);
      }
    }
  });

  test("다른 grant는 거부하고, 다른 인증 값을 보내도 PKCE를 대신하지 못한다", async () => {
    const w = await world();
    const on = await w.server(ON);
    for (const app of [CLAUDE, CHATGPT]) {
      for (const grant_type of ["urn:ietf:params:oauth:grant-type:jwt-bearer", "client_credentials", "urn:ietf:params:oauth:grant-type:token-exchange"]) {
        const r = await w.token(on, app, { grant_type, assertion: "a.b.c" });
        assert.equal(r.status, 400);
        assert.ok(["unsupported_grant_type", "unauthorized_client"].includes(r.body.error), r.body.error);
      }
      const form = await w.code(on, app);
      const { code_verifier: _, ...noVerifier } = form;
      const signed = await w.token(on, app, { ...noVerifier, client_assertion_type: "urn:ietf:params:oauth:client-assertion-type:jwt-bearer", client_assertion: "a.b.c" });
      assert.equal(signed.body.error, "invalid_grant");
    }
  });

  test("앱끼리(같은 앱의 옛 식별자 포함) code와 refresh token을 바꿔 쓰지 못한다", async () => {
    const w = await world();
    const on = await w.server(ON);
    for (const [mine, other] of [[CLAUDE, OLD_CLAUDE], [OLD_CLAUDE, CLAUDE], [CHATGPT, OLD_CHATGPT], [CLAUDE, CHATGPT]]) {
      const stolen = await w.token(on, other, await w.code(on, mine));
      assert.equal(stolen.body.error, "invalid_grant", `${mine.id} code → ${other.id}`);
      const t = await w.connect(on, mine);
      const r = await w.refresh(on, other, t.refresh_token);
      assert.equal(r.body.error, "invalid_grant", `${mine.id} refresh → ${other.id}`);
    }
  });

  test("동의 기록은 client_id마다 따로다. 한 앱에 연결해도 다른 식별자는 로그인과 동의를 새로 거친다", async () => {
    const w = await world();
    const on = await w.server(ON);
    for (const app of [OLD_CLAUDE, CLAUDE, OLD_CHATGPT, CHATGPT]) {
      assert.equal(w.ddb.rawGet(CONSENT, { pk: `Consent#${ACCOUNT}#${app.id}` }), undefined);
      await w.connect(on, app); // connect는 로그인 화면을 거치지 않으면 실패한다
      assert.equal(w.ddb.rawGet(CONSENT, { pk: `Consent#${ACCOUNT}#${app.id}` }).clientId, app.id);
    }
  });
});

describe("문서 권한 상한: 모든 앱이 읽기와 만들기까지다", () => {
  for (const app of [CLAUDE, CHATGPT, OLD_CHATGPT]) {
    test(`${app.id}: 켜면 읽기·만들기를 받고, 수정·삭제는 생기지 않고, 끄면 mcp:read만이다`, async () => {
      const w = await world();
      const [docs, plain] = [await w.server({ ...ON, ...DOCS }), await w.server(ON)];
      const t = await w.connect(docs, app, WIDE);
      assert.deepEqual((await w.verify(t.access_token, DOCS)).scope.split(" ").sort(), WIDE.split(" "));
      const narrowed = await w.refresh(plain, app, t.refresh_token);
      assert.deepEqual([narrowed.status, narrowed.body.scope], [200, MCP]);
      // 서버가 모르는 권한이 섞이면 이용자가 허용해도 연결이 생기지 않는다.
      for (const bad of ["documents:update", "documents:delete"]) await assert.rejects(w.connect(docs, app, `${bad} ${MCP}`), /access_denied/, bad);
      await assert.rejects(w.connect(plain, app, WIDE), /access_denied/, "꺼짐이면 문서 권한 요청은 연결되지 않는다");
    });
  }
});

describe("해제, 탈퇴, 끄기", () => {
  for (const app of [CLAUDE, CHATGPT, OLD_CHATGPT]) {
    test(`${app.id}: 연결을 해제하면 이 연결만 끝나고 다른 앱은 그대로다`, async () => {
      const w = await world();
      const on = await w.server(ON);
      const [t, other] = [await w.connect(on, app), await w.connect(on, OLD_CLAUDE)];
      const r = await w.disconnect(on, app);
      assert.deepEqual([r.status, r.body?.status], [200, "completed"]);
      assert.equal((await w.verify(t.access_token)).ok, false);
      assert.equal((await w.refresh(on, app, t.refresh_token)).body.error, "invalid_grant");
      assert.equal((await w.verify(other.access_token)).ok, true);
      w.shift += 11; // 해제 직후 10초 안의 동의는 해제보다 앞선 것으로 볼 수 있어 거부한다(client_id와 상관없다)
      assert.equal((await w.verify((await w.connect(on, app)).access_token)).ok, true, "다시 연결할 수 있다");
    });

    test(`${app.id}: 탈퇴하거나 이용이 막히면 토큰과 갱신이 거부된다`, async () => {
      for (const status of [{ accountStatus: "WITHDRAWN", devAiAccess: "REVOKED" }, { accountStatus: "ACTIVE", devAiAccess: "REVOKED" }]) {
        const w = await world();
        const on = await w.server(ON);
        const t = await w.connect(on, app);
        w.ddb.rawPut(STATUS, { accountId: ACCOUNT, ...status });
        assert.equal((await w.verify(t.access_token)).ok, false);
        assert.equal((await w.refresh(on, app, t.refresh_token)).body.error, "invalid_grant");
      }
    });

    if (app !== OLD_CHATGPT) test(`${app.id}: 스위치를 끄면 갱신과 해제 시작이 거부되고, 나온 접근 토큰은 만료까지만 듣는다`, async () => {
      const w = await world();
      const [on, off] = [await w.server(ON), await w.server()];
      const t = await w.connect(on, app);
      assert.deepEqual([(await w.refresh(off, app, t.refresh_token)).body.error, (await w.disconnect(off, app)).status], ["invalid_client", 400]);
      assert.equal((await w.verify(t.access_token)).ok, true);
      assert.equal((await w.refresh(on, app, t.refresh_token)).status, 200, "거부된 갱신은 토큰을 쓰지 않아, 다시 켜면 이어진다");
      w.shift += 30 * 60 + 1;
      assert.equal((await w.verify(t.access_token)).ok, false);
    });
  }
});

describe("거절 기록: 등록되지 않은 client_id와 redirect_uri를 구분하고 주소는 남기지 않는다", () => {
  test("고정 코드 한 줄만 남는다", async () => {
    const w = await world();
    const on = await w.server(ON);
    const lines = [];
    const print = console.error;
    resetRefusalWindowForTest();
    console.error = (line) => lines.push(String(line));
    try {
      await w.authorize(on, { id: "https://example.test/client.json", cb: CLAUDE_CALLBACK_URI });
      await w.authorize(on, { id: CLAUDE.id, cb: "https://example.test/callback" });
      await w.token(on, { id: "https://example.test/client.json" }, { grant_type: "refresh_token", refresh_token: "x" });
    } finally { console.error = print; }
    const rec = (route, status, error) => ({ level: "info", event: "oauth_http_refused", status, route, error });
    const seen = lines.filter((l) => l.startsWith("{")).map((l) => JSON.parse(l)).filter((l) => l.event === "oauth_http_refused");
    assert.deepEqual(seen.map((l) => [l.route, l.error]), [["authorize", "invalid_client"], ["authorize", "invalid_redirect_uri"], ["token", "invalid_client"]]);
    assert.deepEqual(seen[0], rec("authorize", 400, "invalid_client"));
    assert.equal(lines.join("\n").includes("example.test"), false);
  });
});

describe("공식 문서 대조 스크립트", () => {
  const docs = {
    [CLAUDE.id]: { client_id: CLAUDE.id, redirect_uris: [CLAUDE.cb], token_endpoint_auth_method: "none" },
    [CHATGPT.id]: { client_id: CHATGPT.id, redirect_uris: [CHATGPT.cb], token_endpoint_auth_method: "private_key_jwt", token_endpoint_auth_methods_supported: ["none", "private_key_jwt"] },
  };
  const serve = (patch = {}) => async (url, init) => {
    assert.ok(url in docs, "고정한 주소만 부른다");
    assert.equal(init.redirect, "manual");
    return patch[url] ? patch[url](init) : new Response(JSON.stringify(docs[url]));
  };
  const check = (patch, options = {}) => { const out = []; return runCheck({ fetchImpl: serve(patch), log: (l) => out.push(JSON.parse(l)), ...options }).then((code) => ({ code, out })); };

  test("같으면 0, 다르면 10, 가져오지 못하면 20이고, 다름이 먼저다", async () => {
    assert.deepEqual(await check(), { code: EXIT.match, out: OFFICIAL_CLIENTS.map((c) => ({ event: "official_client_check", app: c.app, status: "match" })) });
    const changed = { [CLAUDE.id]: () => new Response(JSON.stringify({ ...docs[CLAUDE.id], redirect_uris: ["https://claude.ai/new"] })) };
    const down = { [CHATGPT.id]: () => { throw new Error("down"); } };
    assert.equal((await check(changed)).code, EXIT.differs);
    assert.equal((await check(down)).code, EXIT.unavailable);
    assert.equal((await check({ ...changed, ...down })).code, EXIT.differs);
    assert.deepEqual(EXIT, { match: 0, differs: 10, unavailable: 20 });
  });

  test("리디렉션, 오류 응답, 큰 응답, JSON이 아닌 응답, 시간 초과는 가져오지 못함이다", async () => {
    const reason = async (respond, options) => (await check({ [CLAUDE.id]: respond }, options)).out[0].reason;
    assert.equal(await reason(() => new Response(null, { status: 302, headers: { location: CLAUDE.id } })), "redirected");
    assert.equal(await reason(() => new Response("{}", { status: 404 })), "http_status");
    assert.equal(await reason(() => new Response(JSON.stringify({ ...docs[CLAUDE.id], pad: "x".repeat(MAX_BYTES) }))), "too_large");
    assert.equal(await reason(() => new Response("<html>")), "not_json");
    assert.equal(await reason(({ signal }) => new Promise((_, reject) => { const t = setTimeout(() => {}, 5000); signal.addEventListener("abort", () => { clearTimeout(t); reject(signal.reason); }); }), { timeoutMs: 20 }), "timeout");
    assert.deepEqual(await checkClient({ clientId: "http://claude.ai/x", redirectUri: "x" }, { fetchImpl: () => assert.fail("부르지 않는다") }), { status: "unavailable", reason: "not_https" });
  });

  test("비교 항목: 자기 주소, 우리 redirect_uri, none 지원", () => {
    const [claude] = OFFICIAL_CLIENTS;
    const doc = docs[CLAUDE.id];
    assert.equal(compareDocument(doc, claude), null);
    assert.equal(compareDocument({ ...doc, client_id: CHATGPT.id }, claude), "client_id_changed");
    assert.equal(compareDocument({ ...doc, redirect_uris: [`${CLAUDE.cb}/`] }, claude), "redirect_uri_missing");
    assert.equal(compareDocument({ ...doc, token_endpoint_auth_method: "private_key_jwt" }, claude), "none_not_supported");
    for (const bad of [null, [], "x"]) assert.equal(compareDocument(bad, claude), "not_an_object");
  });
});
