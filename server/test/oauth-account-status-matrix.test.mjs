// 계정 상태 판정 행렬 (RPL-557, 계약 §3.10 판정 지점 6곳).
// 조립된 핸들러를 실제 연결 순서대로 부른다. 가짜 DynamoDB·Parameter·Identity만 쓰고 AWS는 부르지 않는다.
//
// 계약 시험과의 연결
//   T59: 판정 지점 6곳(AS 세션 재개는 로그인 직후와 동의 단계 뒤 두 번) × (REVOKED, 행 없음, 속성 없음, 알 수 없는 값, 읽기 실패, throttle), /revoke·메타데이터는 판정 없음 → 이 파일
//   T68: 비활성(INACTIVE) 상태 행에서 6곳 모두 거부 → 이 파일. 재조정과 가입 완료 전이는 Core 몫이라 여기서 보지 않는다.
//   T53(핸드오프 소비 전 회수)의 소비 쪽 → 이 파일의 "핸드오프 소비" 행
//   함수 단위 판정과 폐기 → oauth-p1.test.mjs, 시각 비교 → oauth-harden.test.mjs·oauth-identity-bridge.test.mjs
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { describe, test } from "node:test";
import { assembleOAuthLambda, loginDepsFromEnv, OAUTH_ENV_NAMES, OAUTH_OPTIONAL_ENV_NAMES } from "../oauth/assemble.mjs";
import { consentKey } from "../oauth/consent-store.mjs";
import { sha256Hex } from "../oauth/dynamo-adapter.mjs";
import { LOGIN_BRIDGE_PURPOSE } from "../oauth/identity-bridge.mjs";
import { CLAUDE_CALLBACK_URI } from "../oauth/provider-config.mjs";
import { createRuntimeVerifier } from "../oauth/runtime-verifier.mjs";
import { commands, createFakeDynamo } from "./oauth/fake-dynamo.mjs";

const ISSUER = "https://auth.example.test";
const RESOURCE = "https://mcp.example.test/mcp";
const CLIENT_ID = "status-matrix-client";
const ACCOUNT = "acct-status-matrix";
const [TOKEN, STATUS, CONSENT, HANDOFF] = ["sm-token", "sm-status", "sm-consent", "sm-handoff"];
const IDENTITY_LOGIN = "https://identity.example.test/login";
const VERIFIER = "v".repeat(50);
const now = () => Math.floor(Date.now() / 1000);
const b64u = (buf) => Buffer.from(buf).toString("base64url");

const env = {
  [OAUTH_ENV_NAMES.issuer]: ISSUER,
  [OAUTH_ENV_NAMES.resourceId]: RESOURCE,
  [OAUTH_ENV_NAMES.clientId]: CLIENT_ID,
  [OAUTH_ENV_NAMES.tokenTable]: TOKEN,
  [OAUTH_ENV_NAMES.accountStatusTable]: STATUS,
  [OAUTH_ENV_NAMES.consentTable]: CONSENT,
  [OAUTH_ENV_NAMES.providerJwkParam]: "sm-jwk",
  [OAUTH_ENV_NAMES.cookieKeysParam]: "sm-cookie",
  [OAUTH_OPTIONAL_ENV_NAMES.consentPath]: "/oauth-consent",
  [OAUTH_OPTIONAL_ENV_NAMES.identityLoginUrl]: IDENTITY_LOGIN,
  [OAUTH_OPTIONAL_ENV_NAMES.handoffTable]: HANDOFF,
};

const { privateKey } = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
const PARAMETERS = {
  "sm-jwk": JSON.stringify({ ...privateKey.export({ format: "jwk" }), kid: "sm-kid", alg: "ES256", use: "sig" }),
  "sm-cookie": JSON.stringify([crypto.randomBytes(32).toString("base64url")]),
};

const url = (loc) => new URL(loc, ISSUER);
const codeOf = (loc) => (loc ? url(loc).searchParams.get("code") : null);
const authQuery = (state) => new URLSearchParams({
  client_id: CLIENT_ID, response_type: "code", redirect_uri: CLAUDE_CALLBACK_URI, scope: "mcp:read", resource: RESOURCE,
  code_challenge: b64u(crypto.createHash("sha256").update(VERIFIER).digest()), code_challenge_method: "S256", state,
}).toString();

const GRANTED = { accountId: ACCOUNT, accountStatus: "ACTIVE", devAiAccess: "GRANTED", version: 3 };

/** 조립된 서버와 쿠키를 가진 브라우저 하나. seen은 /authorize 처리에서 서버가 인정한 계정이다. */
async function world() {
  const ddb = createFakeDynamo({ schemas: { [TOKEN]: ["pk"], [STATUS]: ["accountId"], [CONSENT]: ["pk"], [HANDOFF]: ["nonceHash"] } });
  ddb.rawPut(STATUS, GRANTED);
  const w = { ddb, statusReads: 0, fail: null, seen: [] };
  ddb.client.hook = async (name, input) => {
    if (name !== "GetCommand" || input.TableName !== STATUS) return;
    w.statusReads += 1;
    if (w.fail) throw Object.assign(new Error("injected"), { name: w.fail });
  };
  const syncState = () => "synced";
  const { handler, service } = await assembleOAuthLambda(env, {
    getParameter: async (n) => PARAMETERS[n], dynamoClient: ddb.client, commands, syncState, now,
    ...loginDepsFromEnv(env, { client: ddb.client, commands, now, syncState }),
  });
  service.provider.on("interaction.started", (ctx) => w.seen.push(ctx.oidc.account?.accountId));
  const jar = new Map();
  w.call = async (method, path, { query = "", headers = {}, body = "" } = {}) => {
    const res = await handler({
      rawPath: path, rawQueryString: query, headers, body, isBase64Encoded: false, cookies: [...jar].map(([k, v]) => `${k}=${v}`),
      requestContext: { http: { method, sourceIp: "203.0.113.40" } },
    });
    for (const c of res.cookies ?? []) {
      const [pair] = c.split(";");
      jar.set(pair.slice(0, pair.indexOf("=")), pair.slice(pair.indexOf("=") + 1));
    }
    let parsed = {};
    try { parsed = JSON.parse(res.body); } catch { /* 본문이 JSON이 아니다 */ }
    return { status: res.statusCode, location: res.headers?.location ?? "", body: parsed };
  };
  w.go = (loc) => w.call("GET", url(loc).pathname, { query: url(loc).search.slice(1) });
  w.token = (fields) => w.call("POST", "/token", {
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: CLIENT_ID, resource: RESOURCE, ...fields }).toString(),
  });
  w.exchange = (code) => w.token({ grant_type: "authorization_code", code, redirect_uri: CLAUDE_CALLBACK_URI, code_verifier: VERIFIER });
  w.rows = (prefix) => ddb.dump().filter((r) => r.table === TOKEN && r.item.pk.startsWith(prefix)).map((r) => r.item);
  w.grantRevoked = () => w.rows("Grant#").some((g) => g.revoked === true);
  return w;
}

// 연결 순서. 각 함수는 그 지점 직전까지 정상 계정으로 진행한다.
async function untilHandoff(w) {
  const started = await w.call("GET", "/authorize", { query: authQuery("first") });
  const uid = url(started.location).pathname.split("/").pop();
  const login = await w.go(started.location);
  const nonce = b64u(crypto.randomBytes(32));
  // Core가 동의 확정 뒤에 쓰는 기록이다. 결합값은 로그인 주소로 전달된 값과 같다.
  w.ddb.rawPut(HANDOFF, {
    nonceHash: sha256Hex(nonce), accountId: ACCOUNT, clientId: CLIENT_ID, bindingHash: url(login.location).searchParams.get("bindingHash"),
    createdAt: now() - 1, expiresAt: now() + 60, purpose: LOGIN_BRIDGE_PURPOSE, scope: "mcp:read", consentedAt: now() - 1,
  });
  return { callback: () => w.call("GET", "/oauth/login/callback", { query: `nonce=${nonce}` }), nonce };
}
async function untilResume(w) {
  return (await (await untilHandoff(w)).callback()).location;
}
async function untilConsented(w) {
  const consent = await w.go(await untilResume(w));
  return (await w.go(consent.location)).location;
}
async function untilCode(w) {
  const code = codeOf((await w.go(await untilConsented(w))).location);
  assert.ok(code, "전제: 정상 계정은 code를 받는다");
  return code;
}
async function untilTokens(w) {
  const issued = await w.exchange(await untilCode(w));
  assert.equal(issued.status, 200, "전제: 정상 계정은 토큰을 받는다");
  return issued.body;
}

const noTokens = (r) => {
  assert.equal(r.body.access_token, undefined);
  assert.equal(r.body.refresh_token, undefined);
};
const tokenPoint = (r, w, outage) => {
  noTokens(r);
  if (outage) {
    assert.equal(r.status, 503);
    assert.equal(w.grantRevoked(), false, "읽지 못한 것만으로 연결을 폐기하지 않는다");
  } else {
    assert.equal(r.status, 400);
    assert.equal(r.body.error, "invalid_grant");
  }
};
// 등록된 클라이언트 주소로 표준 오류와 원래 state만 돌려준다. 읽기 실패는 server_error, 계정 거부는 access_denied다.
const errorOnly = (r, error, state) => {
  assert.equal(r.status, 303);
  const u = url(r.location);
  assert.equal(`${u.origin}${u.pathname}`, CLAUDE_CALLBACK_URI);
  assert.deepEqual([u.searchParams.get("error"), u.searchParams.get("state"), u.searchParams.get("code")], [error, state, null]);
};
const resumeError = (r, outage) => errorOnly(r, outage ? "server_error" : "access_denied", "first");

/**
 * 판정 지점. prepare는 직전 상태를 만들고 그 지점을 부르는 함수를 돌려준다.
 * allowed는 정상 계정(대조), denied는 거부를 확인한다. outage는 읽기 실패·throttle일 때 참이다.
 */
const POINTS = {
  "MCP access": {
    prepare: async (w) => {
      const { access_token: at } = await untilTokens(w);
      const verify = await createRuntimeVerifier(env, { loadSdk: async () => ({ client: w.ddb.client, commands }) });
      return () => verify(at);
    },
    allowed: (r) => assert.deepEqual([r.ok, r.accountId], [true, ACCOUNT]),
    denied: (r, w, outage) => assert.deepEqual([r.ok, r.status, r.accountId], [false, outage ? 503 : 401, undefined]),
  },
  "code 교환": {
    prepare: async (w) => { const code = await untilCode(w); return () => w.exchange(code); },
    allowed: (r) => assert.equal(r.status, 200),
    denied: tokenPoint,
  },
  "refresh": {
    prepare: async (w) => {
      const { refresh_token: rt } = await untilTokens(w);
      return () => w.token({ grant_type: "refresh_token", refresh_token: rt });
    },
    allowed: (r) => assert.equal(r.status, 200),
    denied: tokenPoint,
  },
  "AS 세션 재개": {
    prepare: async (w) => { const loc = await untilResume(w); return () => w.go(loc); },
    allowed: (r, w) => {
      assert.equal(r.status, 303);
      assert.equal(url(r.location).pathname.startsWith("/oauth-consent/"), true, "동의 단계로 이어진다");
      assert.equal(w.seen.at(-1), ACCOUNT);
    },
    denied: (r, w, outage) => {
      resumeError(r, outage);
      assert.deepEqual([w.rows("AuthorizationCode#"), w.rows("Grant#")], [[], []], "code와 Grant를 만들지 않는다");
    },
  },
  "AS 세션 재개(동의 단계 뒤)": {
    prepare: async (w) => { const loc = await untilConsented(w); return () => w.go(loc); },
    allowed: (r) => { assert.equal(r.status, 303); assert.ok(codeOf(r.location)); },
    denied: (r, w, outage) => {
      resumeError(r, outage);
      assert.deepEqual(w.rows("AuthorizationCode#"), [], "code를 만들지 않는다");
    },
  },
  "/authorize": {
    // 이미 연결을 마친 AS 세션으로 새 인가를 시작한다. 새 인가는 늘 로그인을 다시 거치므로, 서버가 세션 계정을 인정했는지로 구분한다.
    prepare: async (w) => { await untilCode(w); return () => w.call("GET", "/authorize", { query: authQuery("again") }); },
    allowed: (r, w) => { assert.equal(r.status, 303); assert.equal(w.seen.at(-1), ACCOUNT); },
    denied: async (r, w, outage) => {
      assert.equal(codeOf(r.location), null, "code가 없다");
      if (outage) return errorOnly(r, "server_error", "again");
      assert.equal(w.seen.at(-1), undefined, "세션의 계정을 인정하지 않는다");
      const next = await w.go(r.location);
      assert.ok(next.location.startsWith(`${IDENTITY_LOGIN}?`), "로그인부터 다시 한다");
      return undefined;
    },
  },
  "핸드오프 소비": {
    prepare: async (w) => (await untilHandoff(w)).callback,
    allowed: (r) => assert.equal(r.status, 303),
    denied: (r, w, outage) => {
      assert.equal(r.status, outage ? 503 : 403);
      assert.equal(r.location, "");
      assert.equal(w.ddb.rawGet(CONSENT, { pk: consentKey(ACCOUNT, CLIENT_ID) }), undefined, "동의 기록이 없다");
      assert.equal(w.rows("Session#").some((s) => s.payload?.accountId === ACCOUNT), false, "로그인된 AS 세션이 없다");
    },
  },
};

const withoutAccess = { ...GRANTED };
delete withoutAccess.devAiAccess;
const VALUES = {
  "REVOKED": { row: { ...GRANTED, devAiAccess: "REVOKED" } },
  "행 없음": { row: null },
  "속성 없음": { row: withoutAccess },
  "알 수 없는 값": { row: { ...GRANTED, devAiAccess: "PENDING" } },
  "읽기 실패": { fail: "InternalServerError" },
  "throttle": { fail: "ThrottlingException" },
  // T68. 첫 줄은 accountStatus만으로 거부되는지, 둘째 줄은 재조정이 남기는 상태 그대로를 본다.
  "INACTIVE": { row: { ...GRANTED, accountStatus: "INACTIVE" } },
  "INACTIVE와 자격 회수·차단 시각": { row: { ...GRANTED, accountStatus: "INACTIVE", devAiAccess: "REVOKED", mcpRevokedAfter: now() + 10, revokedAfter: now() + 10 } },
};

for (const [point, p] of Object.entries(POINTS)) {
  describe(`계정 상태 판정 · ${point}`, () => {
    test("정상 계정은 통과한다(대조)", async () => {
      const w = await world();
      const act = await p.prepare(w);
      w.statusReads = 0;
      await p.allowed(await act(), w);
      assert.ok(w.statusReads >= 1, "이 지점에서 상태 행을 읽는다");
    });

    for (const [label, v] of Object.entries(VALUES)) {
      test(`${label}: 거부한다`, async () => {
        const w = await world();
        const act = await p.prepare(w);
        if (v.fail) w.fail = v.fail;
        else if (v.row === null) w.ddb.rawDelete(STATUS, { accountId: ACCOUNT });
        else w.ddb.rawPut(STATUS, v.row);
        w.statusReads = 0;
        await p.denied(await act(), w, v.fail !== undefined);
        assert.ok(w.statusReads >= 1, "이 지점에서 상태 행을 읽는다");
      });
    }
  });
}

describe("계정 상태를 판정하지 않는 경로 (T59)", () => {
  test("/revoke와 메타데이터는 상태 행을 읽지 않고, 상태 저장소 장애에도 응답한다", async () => {
    const w = await world();
    const { refresh_token: rt } = await untilTokens(w);
    w.fail = "InternalServerError";
    w.statusReads = 0;
    const revoked = await w.call("POST", "/revoke", {
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: CLIENT_ID, token: rt, token_type_hint: "refresh_token" }).toString(),
    });
    assert.equal(revoked.status, 200);
    const meta = await w.call("GET", "/.well-known/oauth-authorization-server");
    assert.equal(meta.status, 200);
    assert.equal(w.statusReads, 0);
  });
});
