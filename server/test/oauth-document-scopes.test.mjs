// RPL-633: 문서 권한(documents:read·documents:create)과 재동의 시험. 발효 전 제안이며 기본 꺼짐이다.
// 실제 oidc-provider와 조립 경로를 돌린다. 저장소·Parameter·Identity는 가짜다(AWS를 호출하지 않는다).
// Identity 동의 화면은 이 저장소에 없다. allow()가 "이용자가 허용을 눌렀다"를, 핸드오프를 넣지 않는 것이 "거절했다"를 뜻한다.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { describe, test } from "node:test";
import { assembleOAuthLambda, loginDepsFromEnv } from "../oauth/assemble.mjs";
import { createBacklinkEnumerator, createLostConsentGrantLister } from "../oauth/backlink-proof.mjs";
import { BIND_COOKIE_NAME, bindingHash } from "../oauth/bind.mjs";
import { consentKey, isValidConsent } from "../oauth/consent-store.mjs";
import { createDisconnectService, createFamilyRevoke } from "../oauth/disconnect.mjs";
import { createDynamoAdapterFactory, pkFor, sha256Hex } from "../oauth/dynamo-adapter.mjs";
import { LOGIN_BRIDGE_PURPOSE } from "../oauth/identity-bridge.mjs";
import { createOAuthLambdaEntry } from "../oauth/lambda-handler.mjs";
import { protectedResourceBodyFromEnv } from "../oauth/protected-resource.mjs";
import { CHATGPT_CALLBACK_URI, CLAUDE_CALLBACK_URI, normalizeClientMetadata } from "../oauth/provider-config.mjs";
import { createRuntimeVerifier } from "../oauth/runtime-verifier.mjs";
import { commands, createFakeDynamo } from "./oauth/fake-dynamo.mjs";

const SWITCH = "OAUTH_DOCUMENT_SCOPES";
const SINCE = "OAUTH_DOCUMENT_SCOPES_SINCE"; // 이 시각 이후의 동의만 문서 권한으로 인정한다
const ISSUER = "https://auth.example.test";
const RESOURCE = "https://mcp.example.test/mcp";
const CLIENT = "devai-claude";
const ACCOUNT = "acct-doc-scope-1";
const [TOKEN, STATUS, CONSENT, HANDOFF] = ["ds-token", "ds-status", "ds-consent", "ds-handoff"];
const MCP = "mcp:read";
const WIDE = "mcp:read documents:read documents:create"; // 일부러 정규 순서가 아니다(앱은 순서를 지키지 않는다)
const WIDE_SAVED = "documents:create documents:read mcp:read";
const LOGIN = "https://identity.example.test/login";
const baseEnv = {
  OAUTH_ISSUER: ISSUER, OAUTH_RESOURCE_ID: RESOURCE, OAUTH_CLIENT_ID: CLIENT, OAUTH_CHATGPT_CLIENT_ID: "devai-chatgpt", OAUTH_TOKEN_TABLE: TOKEN,
  OAUTH_ACCOUNT_STATUS_TABLE: STATUS, OAUTH_CONSENT_TABLE: CONSENT, OAUTH_PROVIDER_JWK_PARAM: "jwk", OAUTH_COOKIE_KEYS_PARAM: "cookie",
  OAUTH_CONSENT_PATH: "/oauth-consent", OAUTH_IDENTITY_LOGIN_URL: LOGIN, OAUTH_HANDOFF_TABLE: HANDOFF,
};
// 목록에 있는 계정 해시와 없는 계정 해시(RPL-633). 목록을 바꿔 다시 배포한 상황을 만든다.
function accountHash(id) { return crypto.createHash("sha256").update(`devai-document-hub-allow-v1:${id}`, "utf8").digest("hex"); }
const LIST_WITH_ACCOUNT = accountHash(ACCOUNT);
const LIST_WITHOUT_ACCOUNT = accountHash("someone-else-not-in-test");
const START = Math.floor(Date.now() / 1000);
const envOf = (value, since = String(START), hub = LIST_WITH_ACCOUNT) => ({ ...baseEnv, ...(hub === null ? {} : { OHMYAI_DOCUMENT_HUB_ACCOUNT_HASHES: hub }), ...(value === undefined ? {} : { [SWITCH]: value }), ...(since === null ? {} : { [SINCE]: since }) });
const words = (s) => String(s ?? "").split(" ").filter(Boolean).sort();
const pathOf = (loc) => { const u = new URL(loc, ISSUER); return `${u.pathname}${u.search}`; };
const paramOf = (loc, name) => { try { return new URL(loc).searchParams.get(name); } catch { return null; } };

/** 한 저장소를 켜진 서버와 꺼진 서버가 함께 쓴다. 스위치를 바꿔 다시 배포한 상황을 그대로 만든다. */
async function world() {
  const ddb = createFakeDynamo({ schemas: { [TOKEN]: ["pk"], [STATUS]: ["accountId"], [CONSENT]: ["pk"], [HANDOFF]: ["nonceHash"] } });
  ddb.rawPut(STATUS, { accountId: ACCOUNT, accountStatus: "ACTIVE", devAiAccess: "GRANTED" });
  const { privateKey } = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
  const values = {
    jwk: JSON.stringify({ ...privateKey.export({ format: "jwk" }), kid: "ds", alg: "ES256", use: "sig" }),
    cookie: JSON.stringify([crypto.randomBytes(32).toString("base64url")]),
  };
  const w = { ddb, shift: 0 };
  const now = () => Math.floor(Date.now() / 1000) + w.shift;
  const nowMs = () => Date.now() + w.shift * 1000;
  const syncState = () => "synced";
  const { client } = ddb;
  w.now = now;
  w.assemble = async (value, since, hub = LIST_WITH_ACCOUNT) => {
    const env = envOf(value, since, hub);
    const { handler, consentStore } = await assembleOAuthLambda(env, {
      getParameter: async (n) => values[n], dynamoClient: client, commands, syncState, now, nowMs,
      ...loginDepsFromEnv(env, { client, commands, now, nowMs, syncState }),
    });
    w.store = consentStore;
    return handler;
  };
  w.on = await w.assemble("on");
  w.off = await w.assemble(undefined);
  w.consent = () => ddb.rawGet(CONSENT, { pk: consentKey(ACCOUNT, CLIENT) });
  w.verify = async (value, raw, since, hub = LIST_WITH_ACCOUNT) => (await createRuntimeVerifier(envOf(value, since, hub), { loadSdk: async () => ({ client, commands }), now }))(raw);

  /** 앱의 연결 시작 → Identity 로그인·동의 화면 앞까지. */
  w.begin = async (handler, scope) => {
    w.shift += 11; // 동의 변경 판정의 10초 여유를 지난 뒤 시작한다
    const jar = new Map();
    const call = async (path, query = "") => {
      const res = await handler({ rawPath: path.split("?")[0], rawQueryString: path.split("?")[1] ?? query, headers: {}, body: "", isBase64Encoded: false,
        cookies: [...jar].map(([k, v]) => `${k}=${v}`), requestContext: { http: { method: "GET", sourceIp: "203.0.113.40" } } });
      for (const c of res.cookies ?? []) { const [pair] = c.split(";"); const i = pair.indexOf("="); jar.set(pair.slice(0, i), pair.slice(i + 1)); }
      return { status: res.statusCode, location: res.headers?.location ?? "" };
    };
    const verifier = crypto.randomBytes(32).toString("base64url");
    const started = await call("/authorize", new URLSearchParams({
      client_id: CLIENT, response_type: "code", redirect_uri: CLAUDE_CALLBACK_URI, scope, resource: RESOURCE, state: "s",
      code_challenge: crypto.createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256",
    }).toString());
    if (started.location.startsWith(CLAUDE_CALLBACK_URI)) return { started };
    const screen = await call(pathOf(started.location));
    return { started, screen, call, verifier, handler, uid: pathOf(started.location).split("/").pop(), bind: jar.get(BIND_COOKIE_NAME) };
  };
  /** 이용자가 화면에서 허용했다. 화면에 보인 scope를 그대로 핸드오프에 쓴다. 앱이 받는 마지막 주소를 돌려준다. */
  w.allow = async (flow, scope = paramOf(flow.screen.location, "scope")) => {
    const nonce = crypto.randomBytes(32).toString("base64url");
    ddb.rawPut(HANDOFF, { nonceHash: sha256Hex(nonce), accountId: ACCOUNT, clientId: CLIENT, bindingHash: bindingHash(flow.bind, flow.uid),
      createdAt: now() - 1, expiresAt: now() + 60, purpose: LOGIN_BRIDGE_PURPOSE, scope, consentedAt: now() - 1 });
    let r = await flow.call(`/oauth/login/callback?nonce=${nonce}`);
    for (let i = 0; i < 4 && r.location && !r.location.startsWith(CLAUDE_CALLBACK_URI); i += 1) r = await flow.call(pathOf(r.location));
    return r;
  };
  w.token = async (handler, form) => {
    const res = await handler({ rawPath: "/token", rawQueryString: "", headers: { "content-type": "application/x-www-form-urlencoded" }, isBase64Encoded: false,
      body: new URLSearchParams({ client_id: CLIENT, ...form }).toString(), requestContext: { http: { method: "POST", sourceIp: "203.0.113.40" } } });
    return { status: res.statusCode, body: JSON.parse(res.body) };
  };
  w.exchange = (flow, end, handler = flow.handler) => w.token(handler, { grant_type: "authorization_code", code: paramOf(end.location, "code"), code_verifier: flow.verifier, redirect_uri: CLAUDE_CALLBACK_URI });
  w.refresh = (handler, token, extra = {}) => w.token(handler, { grant_type: "refresh_token", refresh_token: token, ...extra });
  w.connect = async (handler, scope) => {
    const flow = await w.begin(handler, scope);
    const end = await w.allow(flow);
    assert.ok(paramOf(end.location, "code"), `연결이 끝나야 한다: ${end.status} ${end.location}`);
    const r = await w.exchange(flow, end);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.ok(r.body.refresh_token, "refresh token이 나온다");
    return r.body;
  };
  w.disconnect = async () => {
    w.shift += 1;
    const enumerate = createBacklinkEnumerator({ client, commands, grantTable: TOKEN, consentTable: CONSENT });
    const familyRevoke = createFamilyRevoke({
      enumerate, listLostGrants: createLostConsentGrantLister({ client, commands, grantTable: TOKEN, consentTable: CONSENT }),
      revokeGrant: (id, range) => createDynamoAdapterFactory({ client, commands, tableName: TOKEN, now })("Grant").revokeGrantRecord(id, range),
      confirmRevoked: async (id) => { const g = ddb.rawGet(TOKEN, { pk: pkFor("Grant", id) }); return !g || g.revoked === true; },
    });
    return createDisconnectService({ consent: w.store, familyRevoke, store: { client, commands, tableName: TOKEN }, now })
      .consume({ accountId: ACCOUNT, clientId: CLIENT, disconnectKey: "k1" });
  };
  return w;
}

const get = async (handler, rawPath) => handler({ rawPath, rawQueryString: "", headers: {}, requestContext: { http: { method: "GET", sourceIp: "203.0.113.40" } } });

describe("스위치: 값이 정확히 on일 때만 켜진다", () => {
  const OFF_PRM = JSON.stringify({ resource: RESOURCE, authorization_servers: [ISSUER], bearer_methods_supported: ["header"], scopes_supported: [MCP] });
  for (const value of [undefined, "", "off", "ON", "On", " on", "on ", "true", "1"]) {
    test(`${JSON.stringify(value)}: 공개 정보와 앱 등록이 지금과 같다`, async () => {
      const w = await world();
      const handler = await w.assemble(value);
      assert.equal(protectedResourceBodyFromEnv(envOf(value)), OFF_PRM, "MCP 서버");
      assert.equal((await get(handler, "/.well-known/oauth-protected-resource")).body, OFF_PRM, "OAuth 서버(조립 뒤)");
      const entry = createOAuthLambdaEntry({ env: envOf(value), loadDeps: async () => { throw new Error("조립하지 않는다"); } });
      assert.equal((await get(entry, "/.well-known/oauth-protected-resource")).body, OFF_PRM, "OAuth 서버(조립 전)");
      assert.deepEqual(JSON.parse((await get(handler, "/.well-known/oauth-authorization-server")).body).scopes_supported, [MCP, "openid"]); // openid는 라이브러리가 늘 더한다
    });
  }

  test("on: 두 서버의 공개 정보에 문서 권한 두 개가 더해진다", async () => {
    const w = await world();
    const entry = createOAuthLambdaEntry({ env: envOf("on"), loadDeps: async () => { throw new Error("조립하지 않는다"); } });
    const bodies = [protectedResourceBodyFromEnv(envOf("on")), (await get(w.on, "/.well-known/oauth-protected-resource")).body, (await get(entry, "/.well-known/oauth-protected-resource")).body];
    for (const body of bodies) assert.deepEqual(JSON.parse(body).scopes_supported, [MCP, "documents:read", "documents:create"]);
    assert.deepEqual(JSON.parse((await get(w.on, "/.well-known/oauth-authorization-server")).body).scopes_supported, [MCP, "documents:read", "documents:create", "openid"]);
  });

  test("on이어도 문서 권한은 devai-claude만 요청할 수 있다(인증 계약 부록 T.2). ChatGPT 앱은 mcp:read만 된다", async () => {
    const w = await world();
    const start = async (scope) => (await w.on({ rawPath: "/authorize", headers: {}, requestContext: { http: { method: "GET", sourceIp: "203.0.113.40" } }, rawQueryString: new URLSearchParams({
      client_id: "devai-chatgpt", response_type: "code", redirect_uri: CHATGPT_CALLBACK_URI, scope, resource: RESOURCE, state: "s", code_challenge: "A".repeat(43), code_challenge_method: "S256",
    }).toString() })).headers.location;
    assert.equal(paramOf(await start(WIDE), "error"), "invalid_scope");
    assert.match(await start(MCP), /oauth-consent/);
  });

  test("앱 등록: 꺼짐이면 문서 권한을 거부하고, 켜져도 mcp:read 없는 등록은 거부한다", () => {
    const meta = (scope) => ({ client_id: "c", redirect_uris: [CLAUDE_CALLBACK_URI], scope });
    assert.throws(() => normalizeClientMetadata(meta(WIDE)));
    assert.equal(normalizeClientMetadata(meta(MCP)).scope, MCP);
    assert.deepEqual(words(normalizeClientMetadata(meta(WIDE), { documentScopes: true }).scope), words(WIDE));
    assert.equal(normalizeClientMetadata(meta(undefined), { documentScopes: true }).scope, MCP, "생략하면 넓히지 않는다");
    assert.throws(() => normalizeClientMetadata(meta("documents:read"), { documentScopes: true }));
    assert.throws(() => normalizeClientMetadata(meta("mcp:read documents:delete"), { documentScopes: true }));
  });
});

describe("꺼짐: 지금 공개된 연결과 같다", () => {
  test("mcp:read 연결, 갱신, 확인이 그대로다", async () => {
    const w = await world();
    const t = await w.connect(w.off, MCP);
    assert.equal(t.scope, MCP);
    const r = await w.refresh(w.off, t.refresh_token);
    assert.equal(r.body.scope, MCP);
    const v = await w.verify(undefined, r.body.access_token);
    assert.deepEqual([v.ok, v.scope], [true, MCP]);
  });

  test("문서 권한을 함께 요청하면 허용을 눌러도 연결이 생기지 않는다", async () => {
    const w = await world();
    const end = await w.allow(await w.begin(w.off, WIDE));
    assert.equal(paramOf(end.location, "code"), null);
    assert.equal(paramOf(end.location, "error"), "access_denied");
  });

  test("목록 없음·스위치 꺼짐: 문서 권한을 함께 요청해도 지금처럼 access_denied이고 mcp:read 연결도 만들지 않는다", async () => {
    const w = await world();
    const off = await w.assemble(undefined, undefined, null);
    const end = await w.allow(await w.begin(off, WIDE));
    assert.equal(paramOf(end.location, "code"), null);
    assert.equal(paramOf(end.location, "error"), "access_denied");
  });
});

describe("켜짐: 새 권한은 다시 동의해야 생긴다", () => {
  test("동의 화면에 요청한 권한이 모두 전달되고, 허용하면 그 권한의 토큰이 나온다", async () => {
    const w = await world();
    const flow = await w.begin(w.on, WIDE);
    assert.ok(flow.screen.location.startsWith(LOGIN));
    assert.equal(paramOf(flow.screen.location, "scope"), WIDE_SAVED);
    const r = await w.exchange(flow, await w.allow(flow));
    assert.deepEqual(words(r.body.scope), words(WIDE));
    assert.equal(w.consent().scope, WIDE_SAVED);
    const v = await w.verify("on", r.body.access_token);
    assert.deepEqual([v.ok, words(v.scope)], [true, words(WIDE)]);
  });

  test("일부만 요청하면 요청한 것만 생긴다", async () => {
    const w = await world();
    assert.deepEqual(words((await w.connect(w.on, "mcp:read documents:create")).scope), words("mcp:read documents:create"));
  });

  test("mcp:read만 가진 기존 사용자: 갱신과 재연결이 그대로이고 새 권한이 붙지 않는다", async () => {
    const w = await world();
    const old = await w.connect(w.off, MCP);
    const before = w.consent();
    const r = await w.refresh(w.on, old.refresh_token);
    assert.equal(r.body.scope, MCP);
    assert.deepEqual(w.consent(), before, "갱신은 동의 기록을 바꾸지 않는다");
    assert.equal((await w.connect(w.on, MCP)).scope, MCP);
    assert.equal(w.consent().scope, MCP);
  });

  test("기존 사용자가 새 권한을 요청하면 동의 화면이 반드시 나오고, 거절하면 기존 연결과 동의가 그대로다", async () => {
    const w = await world();
    const old = await w.connect(w.on, MCP);
    const before = w.consent();
    const flow = await w.begin(w.on, WIDE);
    assert.ok(flow.screen.location.startsWith(LOGIN), "허용 없이 code로 가지 않는다");
    assert.equal(paramOf(flow.screen.location, "scope"), WIDE_SAVED);
    // 거절: 핸드오프가 없다. 화면을 건너뛰어 돌아와도 열리지 않는다.
    assert.equal((await flow.call("/oauth/login/callback?nonce=never-issued")).status, 403);
    assert.deepEqual(w.consent(), before);
    assert.equal((await w.verify("on", old.access_token)).scope, MCP);
    assert.equal((await w.refresh(w.on, old.refresh_token)).body.scope, MCP);
  });

  test("화면에서 허용한 권한이 요청과 다르면 아무것도 바뀌지 않는다", async () => {
    const w = await world();
    await w.connect(w.on, MCP);
    const before = w.consent();
    const end = await w.allow(await w.begin(w.on, WIDE), MCP);
    assert.equal(end.status, 403);
    assert.deepEqual(w.consent(), before);
  });

  test("새로 동의해도 옛 refresh token에는 새 권한이 붙지 않는다", async () => {
    const w = await world();
    const old = await w.connect(w.on, MCP);
    assert.deepEqual(words((await w.connect(w.on, WIDE)).scope), words(WIDE));
    const r = await w.refresh(w.on, old.refresh_token);
    assert.equal(r.body.scope, MCP);
    assert.equal((await w.refresh(w.on, r.body.refresh_token, { scope: WIDE })).body.error, "invalid_scope", "갱신 때 넓혀 달라고 해도 거부한다");
  });

  test("갱신 때 좁혀 받을 수 있고, 좁힌 토큰은 좁은 권한만 갖는다", async () => {
    const w = await world();
    const t = await w.connect(w.on, WIDE);
    assert.equal((await w.refresh(w.on, t.refresh_token, { scope: MCP })).body.scope, MCP);
  });

  for (const scope of ["documents:read", "documents:create", "documents:read documents:create"]) {
    test(`mcp:read 없이 ${scope}만 요청하면 동의 화면 전에 invalid_scope로 끝난다`, async () => {
      const w = await world();
      const { started, screen } = await w.begin(w.on, scope);
      assert.equal(screen, undefined);
      assert.equal(paramOf(started.location, "error"), "invalid_scope");
      assert.equal(w.consent(), undefined);
    });
  }
});

describe("켜짐: 동의 기록보다 넓은 토큰이 나오지 않는다", () => {
  test("나중에 mcp:read만 다시 동의하면 옛 넓은 연결의 갱신도 좁아진다", async () => {
    const w = await world();
    const wide = await w.connect(w.on, WIDE);
    await w.connect(w.on, MCP);
    assert.equal(w.consent().scope, MCP);
    const r = await w.refresh(w.on, wide.refresh_token);
    assert.equal(r.status, 200);
    assert.equal(r.body.scope, MCP);
  });

  test("code를 받은 뒤 동의가 좁아지면 교환한 토큰도 좁다", async () => {
    const w = await world();
    const flow = await w.begin(w.on, WIDE);
    const end = await w.allow(flow);
    w.ddb.rawPut(CONSENT, { ...w.consent(), scope: MCP });
    assert.equal((await w.exchange(flow, end)).body.scope, MCP);
  });

  test("동의 기록이 사라지면 갱신에서 문서 권한이 빠진다", async () => {
    const w = await world();
    const t = await w.connect(w.on, WIDE);
    await w.ddb.client.send(new commands.DeleteCommand({ TableName: CONSENT, Key: { pk: consentKey(ACCOUNT, CLIENT) } }));
    const r = await w.refresh(w.on, t.refresh_token);
    assert.equal(words(r.body.scope).some((s) => s.startsWith("documents:")), false);
  });

  test("동의 기록을 읽지 못하면 503이고, 같은 refresh token으로 다시 할 수 있다", async () => {
    const w = await world();
    const t = await w.connect(w.on, WIDE);
    let fail = true;
    w.ddb.client.hook = async (name, input) => {
      if (fail && name === "GetCommand" && input?.TableName === CONSENT) throw Object.assign(new Error("throttled"), { name: "ThrottlingException" });
    };
    assert.equal((await w.refresh(w.on, t.refresh_token)).status, 503);
    fail = false;
    assert.deepEqual(words((await w.refresh(w.on, t.refresh_token)).body.scope), words(WIDE));
  });

  test("동의 판정: 요청한 권한이 모두 기록에 있어야 하고, 꺼짐이면 문서 권한은 인정하지 않는다", () => {
    const rec = (scope) => ({ accountId: "a", clientId: "c", resource: RESOURCE, consentedAt: 100, scope });
    const ok = (saved, scope, on, since = 99) => isValidConsent(rec(saved), {}, { now: 110, accountId: "a", clientId: "c", resource: RESOURCE, scope, documentScopesSince: on ? since : null });
    assert.equal(ok(WIDE_SAVED, WIDE, true), true);
    assert.equal(ok(WIDE_SAVED, MCP, true), true);
    assert.equal(ok(MCP, WIDE, true), false);
    assert.equal(ok("documents:read mcp:read", WIDE, true), false);
    assert.equal(ok("documents:read", "documents:read", true), false, "mcp:read 없는 요청");
    assert.equal(ok(`${WIDE_SAVED} other`, `${WIDE} other`, true), false, "모르는 권한");
    assert.equal(ok(WIDE_SAVED, WIDE, false), false);
    assert.equal(ok(WIDE_SAVED, "documents:read", undefined), false);
    assert.equal(ok(WIDE_SAVED, MCP, false), true);
    assert.equal(ok(WIDE_SAVED, WIDE, true, 100), false, "기준과 같은 시각");
    assert.equal(ok(WIDE_SAVED, MCP, true, 100), true, "mcp:read는 기준 시각을 보지 않는다");
  });
});

describe("기준 시각: 그 뒤의 동의만 문서 권한으로 인정한다 (제안, 발효 전)", () => {
  const BAD = { 없음: null, 빈값: "", 문자: "today", "ISO 형식": "2026-12-24T00:00:00Z", 밀리초: String(START * 1000), 소수: `${START}.5`, 음수: `-${START}`, 공백: ` ${START}`, "앞의 0": `0${START}`, 미래: String(START + 3600) };
  for (const [name, since] of Object.entries(BAD)) {
    test(`${name}: on이어도 켜진 것으로 보지 않고 mcp:read는 그대로다`, async () => {
      const w = await world();
      const wide = await w.connect(w.on, WIDE);
      const handler = await w.assemble("on", since);
      const prm = [protectedResourceBodyFromEnv(envOf("on", since)), (await get(handler, "/.well-known/oauth-protected-resource")).body];
      for (const body of prm) assert.deepEqual(JSON.parse(body).scopes_supported, [MCP]);
      assert.equal((await w.verify("on", wide.access_token, since)).scope, MCP);
      assert.equal((await w.refresh(handler, wide.refresh_token)).body.scope, MCP);
      assert.equal((await w.connect(handler, MCP)).scope, MCP);
    });
  }

  test("껐다가 새 기준 시각으로 켜면 옛 문서 동의가 되살아나지 않고, 다시 동의하면 생긴다", async () => {
    const w = await world();
    const old = await w.connect(w.on, WIDE);
    w.shift += 60;
    const since = String(w.now());
    const again = await w.assemble("on", since);
    w.shift += 1;
    const v = await w.verify("on", old.access_token, since);
    assert.deepEqual([v.ok, v.scope], [true, MCP]);
    const r = await w.refresh(again, old.refresh_token);
    assert.equal(r.body.scope, MCP);
    // 8시간 안의 같은 권한이어도 기준 시각 앞의 동의는 다시 쓰지 않고, 방금 누른 허용으로 새로 적는다.
    const before = w.consent().consentedAt;
    const fresh = await w.connect(again, WIDE);
    assert.deepEqual(words(fresh.scope), words(WIDE));
    assert.ok(w.consent().consentedAt > before);
    assert.deepEqual(words((await w.verify("on", fresh.access_token, since)).scope), words(WIDE));
    assert.equal((await w.refresh(again, r.body.refresh_token)).body.scope, MCP, "다른 연결의 새 동의로 옛 연결이 넓어지지 않는다");
  });

  test("다시 켠 뒤 다른 연결이 먼저 동의해도, 그동안 갱신하지 않은 옛 연결은 넓어지지 않는다", async () => {
    const w = await world();
    const idle = await w.connect(w.on, WIDE);
    w.shift += 60;
    const again = await w.assemble("on", String(w.now()));
    await w.connect(again, WIDE);
    assert.equal((await w.refresh(again, idle.refresh_token)).body.scope, MCP);
  });

  test("경계: 기준과 같은 시각의 동의와 토큰은 인정하지 않고 1초 뒤부터 인정한다", async () => {
    const w = await world();
    const t = await w.connect(w.on, WIDE);
    const { consentedAt } = w.consent();
    const issuedAt = w.ddb.rawGet(TOKEN, { pk: pkFor("AccessToken", sha256Hex(t.access_token)) })?.issuedAt ?? w.now();
    assert.equal((await w.verify("on", t.access_token, String(issuedAt))).scope, MCP);
    const later = await w.assemble("on", String(consentedAt - 1));
    const r = await w.refresh(later, t.refresh_token);
    assert.deepEqual(words(r.body.scope), words(WIDE));
    const same = await w.assemble("on", String(consentedAt));
    assert.equal((await w.refresh(same, r.body.refresh_token)).body.scope, MCP);
  });
});

describe("MCP 검증기: 토큰뿐 아니라 연결의 동의 시각도 기준 시각 뒤여야 한다", () => {
  test("MCP 서버만 새 기준 시각으로 켜져도, 갱신으로 새로 나온 토큰이 옛 동의를 되살리지 않는다", async () => {
    const w = await world();
    const t = await w.connect(w.on, WIDE);
    w.shift += 60;
    const since = String(w.now());
    w.shift += 60;
    const r = await w.refresh(w.on, t.refresh_token); // OAuth 서버는 아직 옛 기준 시각이다
    assert.deepEqual(words(r.body.scope), words(WIDE));
    const v = await w.verify("on", r.body.access_token, since);
    assert.deepEqual([v.ok, v.scope], [true, MCP]);
  });

  for (const [name, value] of [["없음", undefined], ["문자열", String(START + 9)], ["null", null]]) {
    test(`연결의 동의 시각이 틀리면(${name}) 문서 권한만 닫힌다`, async () => {
      const w = await world();
      const t = await w.connect(w.on, WIDE);
      const { item } = w.ddb.dump().find((r) => r.table === TOKEN && r.item.model === "Grant");
      const { consentedAt, ...rest } = item;
      w.ddb.rawPut(TOKEN, value === undefined ? rest : { ...rest, consentedAt: value });
      const v = await w.verify("on", t.access_token);
      assert.deepEqual([v.ok, v.scope], [true, MCP]);
    });
  }

  test("경계: 동의가 기준과 같은 초면 닫히고 1초 앞이 기준이면 열린다", async () => {
    const w = await world();
    const t = await w.connect(w.on, WIDE);
    const { consentedAt } = w.consent();
    assert.equal((await w.verify("on", t.access_token, String(consentedAt))).scope, MCP);
    assert.deepEqual(words((await w.verify("on", t.access_token, String(consentedAt - 1))).scope), words(WIDE));
  });
});

describe("한 번 좁아진 연결은 다른 연결의 동의로 넓어지지 않는다", () => {
  test("좁아진 상태로 갱신한 연결은 다른 연결이 넓게 동의해도 mcp:read다", async () => {
    const w = await world();
    const wide = await w.connect(w.on, WIDE);
    await w.connect(w.on, MCP);
    const narrowed = await w.refresh(w.on, wide.refresh_token);
    assert.equal(narrowed.body.scope, MCP);
    await w.connect(w.on, WIDE);
    assert.equal((await w.refresh(w.on, narrowed.body.refresh_token)).body.scope, MCP);
  });

  test("꺼진 동안 갱신하거나 code를 바꾼 연결의 새 refresh token에는 문서 권한이 남지 않는다", async () => {
    const w = await world();
    const t = await w.connect(w.on, WIDE);
    const a = await w.refresh(w.off, t.refresh_token);
    assert.equal((await w.refresh(w.on, a.body.refresh_token)).body.scope, MCP);
    const flow = await w.begin(w.on, WIDE);
    const b = await w.exchange(flow, await w.allow(flow), w.off);
    assert.equal((await w.refresh(w.on, b.body.refresh_token)).body.scope, MCP);
  });

  test("앱이 이번만 좁게 갱신한 것은 동의를 줄이지 않는다", async () => {
    const w = await world();
    const t = await w.connect(w.on, WIDE);
    const r = await w.refresh(w.on, t.refresh_token, { scope: MCP });
    assert.deepEqual(words((await w.refresh(w.on, r.body.refresh_token)).body.scope), words(WIDE));
  });
});

describe("다시 끔, 한쪽만 켜짐, 연결 해제", () => {
  test("스위치를 끄면 이미 나온 문서 권한이 효력을 잃고 mcp:read는 계속된다", async () => {
    const w = await world();
    const t = await w.connect(w.on, WIDE);
    const v = await w.verify(undefined, t.access_token);
    assert.deepEqual([v.ok, v.scope], [true, MCP], "MCP 서버를 끄면 남은 토큰에서도 바로 빠진다");
    const r = await w.refresh(w.off, t.refresh_token);
    assert.equal(r.body.scope, MCP, "OAuth 서버를 끄면 갱신에서 빠진다");
    assert.equal((await w.verify("on", r.body.access_token)).scope, MCP);
  });

  test("켜진 동안 받은 code를 꺼진 서버에서 바꾸면 mcp:read만 나온다", async () => {
    const w = await world();
    const flow = await w.begin(w.on, WIDE);
    assert.equal((await w.exchange(flow, await w.allow(flow), w.off)).body.scope, MCP);
  });

  test("연결을 끊으면 두 권한 모두 거부되고, 다시 동의하면 새로 연결된다", async () => {
    const w = await world();
    const t = await w.connect(w.on, WIDE);
    assert.equal((await w.disconnect()).status, "completed");
    for (const value of ["on", undefined]) assert.equal((await w.verify(value, t.access_token)).ok, false);
    assert.equal((await w.refresh(w.on, t.refresh_token)).body.error, "invalid_grant");
    const again = await w.begin(w.on, WIDE);
    assert.ok(again.screen.location.startsWith(LOGIN), "끊은 뒤에도 동의 화면을 거친다");
    assert.equal((await w.verify("on", (await w.connect(w.on, MCP)).access_token)).scope, MCP);
  });

  test("계정 이용이 막히면 문서 권한도 함께 거부된다", async () => {
    const w = await world();
    const t = await w.connect(w.on, WIDE);
    w.ddb.rawPut(STATUS, { accountId: ACCOUNT, accountStatus: "ACTIVE", devAiAccess: "REVOKED" });
    assert.equal((await w.verify("on", t.access_token)).ok, false);
    assert.equal((await w.refresh(w.on, t.refresh_token)).status, 400);
  });

  test("두 연결을 동시에 진행하면 먼저 끝난 쪽만 되고, 늦은 쪽은 처음부터 다시 한다", async () => {
    const w = await world();
    const narrow = await w.begin(w.on, MCP);
    const wide = await w.begin(w.on, WIDE);
    const done = await w.exchange(wide, await w.allow(wide));
    assert.deepEqual(words(done.body.scope), words(WIDE));
    const saved = w.consent();
    const late = await w.allow(narrow);
    assert.equal(paramOf(late.location, "code"), null);
    assert.deepEqual(w.consent(), saved, "늦은 쪽이 동의를 덮지 않는다");
  });

  test("동시에 도착한 두 허용: 나온 토큰은 남은 동의 기록보다 넓지 않다", async () => {
    const w = await world();
    const flows = [await w.begin(w.on, MCP), await w.begin(w.on, WIDE)];
    const ends = await Promise.all(flows.map((f) => w.allow(f)));
    const issued = ends.map((end, i) => [flows[i], end]).filter(([, end]) => paramOf(end.location, "code"));
    assert.ok(issued.length <= 1);
    for (const [flow, end] of issued) {
      const r = await w.exchange(flow, end);
      assert.ok(words(r.body.scope).every((s) => words(w.consent().scope).includes(s)));
    }
  });
});

describe("목록 밖 계정과 목록 변경 (RPL-633)", () => {
  test("목록 밖 계정이 문서 권한을 함께 요청해도 mcp:read만 연결되고, 저장된 동의에도 문서 권한이 없다", async () => {
    const w = await world();
    const outside = await w.assemble("on", undefined, LIST_WITHOUT_ACCOUNT);
    const issued = await w.connect(outside, WIDE);
    assert.deepEqual(words(issued.scope), [MCP]);
    assert.deepEqual(words(w.consent().scope), [MCP], "동의 행에 문서 권한을 남기지 않는다");
  });

  test("목록 밖에서 받은 동의는 나중에 목록에 들어가도 다시 동의하기 전까지 문서 권한이 없다", async () => {
    const w = await world();
    const outside = await w.assemble("on", undefined, LIST_WITHOUT_ACCOUNT);
    const first = await w.connect(outside, MCP);
    const inside = await w.assemble("on", undefined, LIST_WITH_ACCOUNT);
    const r = await w.refresh(inside, first.refresh_token);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(words(r.body.scope), [MCP]);
    const v = await w.verify("on", first.access_token, undefined, LIST_WITH_ACCOUNT);
    assert.equal(v.ok, true);
    assert.deepEqual(words(v.scope), [MCP]);
  });

  test("목록에 있던 계정이 목록에서 빠지면 기존 토큰과 갱신에서 문서 권한을 잃고 mcp:read는 계속된다", async () => {
    const w = await world();
    const inside = await w.assemble("on", undefined, LIST_WITH_ACCOUNT);
    const issued = await w.connect(inside, WIDE);
    assert.ok(words(issued.scope).includes("documents:read"));
    const before = await w.verify("on", issued.access_token, undefined, LIST_WITH_ACCOUNT);
    assert.ok(words(before.scope).includes("documents:read"));
    const after = await w.verify("on", issued.access_token, undefined, LIST_WITHOUT_ACCOUNT);
    assert.equal(after.ok, true, "mcp:read 토큰은 계속 통과한다");
    assert.deepEqual(words(after.scope), [MCP]);
    const outside = await w.assemble("on", undefined, LIST_WITHOUT_ACCOUNT);
    const r = await w.refresh(outside, issued.refresh_token);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(words(r.body.scope), [MCP]);
  });

  test("스위치가 꺼져 있으면 목록이 있어도 목록 안 계정의 문서 권한은 나오지 않는다", async () => {
    const w = await world();
    const handler = await w.assemble(undefined, undefined, LIST_WITH_ACCOUNT);
    const issued = await w.connect(handler, MCP);
    assert.deepEqual(words(issued.scope), [MCP]);
    const v = await w.verify(undefined, issued.access_token, undefined, LIST_WITH_ACCOUNT);
    assert.deepEqual(words(v.scope), [MCP]);
  });
  for (const [label, hub] of [["없음", null], ["빈 값", ""], ["깨진 값", `${LIST_WITH_ACCOUNT},zz`], ["all", "all"]]) {
    test(`허용 목록 ${label}: 스위치가 켜져도 문서 권한 연결이 나오지 않고 mcp:read 연결은 성공한다`, async () => {
      const w = await world();
      const handler = await w.assemble("on", undefined, hub);
      const issued = await w.connect(handler, WIDE);
      assert.deepEqual(words(issued.scope), [MCP]);
      const v = await w.verify("on", issued.access_token, undefined, hub);
      assert.equal(v.ok, true);
      assert.deepEqual(words(v.scope), [MCP]);
    });
  }
});
