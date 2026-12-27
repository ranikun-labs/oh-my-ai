// OAuth 서비스 조립(oauth/assemble.mjs) 테스트 (RPL-448 2단계). 가짜 DynamoDB·가짜 Parameter만 쓴다. AWS를 호출하지 않는다.
// 로그인·동의 화면(Identity Bridge)은 주입점만 있다. /authorize를 HTTP로 끝까지 도는 흐름은 NOT_RUN이고, 발급 코드는 provider 모델로 만든다.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import vm from "node:vm";
import { describe, test } from "node:test";
import { assembleOAuthLambda, OAUTH_ENV_NAMES, readOAuthEnv } from "../oauth/assemble.mjs";
import { consentKey, createConsentStore } from "../oauth/consent-store.mjs";
import { CLAUDE_CALLBACK_URI } from "../oauth/provider-config.mjs";
import { DISCONNECT_PAGE_HTML, buildDisconnectPageHtml, disconnectPageResponse } from "../oauth/disconnect-page.mjs";
import { createBacklinkEnumerator } from "../oauth/backlink-proof.mjs";
import { createDynamoAdapterFactory, grantConsentScope, issuanceKey, issuanceSnapshotScope, pkFor } from "../oauth/dynamo-adapter.mjs";
import { createDisconnectService, createFamilyRevoke } from "../oauth/disconnect.mjs";
import { commands, createFakeDynamo } from "./oauth/fake-dynamo.mjs";

const ISSUER = "https://auth.example.test";
const RESOURCE = "https://mcp.example.test/mcp";
const CLIENT_ID = "rpl448-assembly-client";
const ACCOUNT = "acct-assembly-1";
const TABLE = "live-token-table"; // fake-dynamo 기본 키 스키마(pk)가 있는 이름
const STATUS = "live-status-table"; // 기본 키 스키마(accountId)
const CONSENT = "assembly-consent-table";
const newDynamo = () => createFakeDynamo({ schemas: { [CONSENT]: Object.freeze(["pk"]) } });
const NOW = () => Math.floor(Date.now() / 1000);
let elapsedMs = 0; // 새 인가 시작 전에 흐른 시간(동의 변경 표식의 ms 시계)
const nowMs = () => Date.now() + elapsedMs;
const JWK_PARAM = "assembly-provider-jwk";
const COOKIE_PARAM = "assembly-cookie-keys";

const fullEnv = {
  [OAUTH_ENV_NAMES.issuer]: ISSUER,
  [OAUTH_ENV_NAMES.resourceId]: RESOURCE,
  [OAUTH_ENV_NAMES.clientId]: CLIENT_ID,
  [OAUTH_ENV_NAMES.tokenTable]: TABLE,
  [OAUTH_ENV_NAMES.accountStatusTable]: STATUS,
  [OAUTH_ENV_NAMES.consentTable]: CONSENT,
  [OAUTH_ENV_NAMES.providerJwkParam]: JWK_PARAM,
  [OAUTH_ENV_NAMES.cookieKeysParam]: COOKIE_PARAM,
};

function parameterStore() {
  const { privateKey } = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = { ...privateKey.export({ format: "jwk" }), kid: "assembly-kid", alg: "ES256", use: "sig" };
  const values = { [JWK_PARAM]: JSON.stringify(jwk), [COOKIE_PARAM]: JSON.stringify([crypto.randomBytes(32).toString("base64url")]) };
  return async (name) => values[name];
}

const b64u = (buf) => Buffer.from(buf).toString("base64url");

function fnEvent({ method = "POST", rawPath = "/token", headers = {}, body = "" } = {}) {
  return {
    rawPath, rawQueryString: "", headers, body, isBase64Encoded: false,
    requestContext: { http: { method, sourceIp: "203.0.113.40" } },
  };
}

async function form(handler, path, fields) {
  const res = await handler(fnEvent({ rawPath: path, headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(fields).toString() }));
  return { status: res.statusCode, body: res.body ? JSON.parse(res.body) : {} };
}

// 발급 코드 준비: Grant 저장은 검증한 동의 결합값(consentRef·consentedAt) 범위 안에서만 한다(O472-M01).
// 기록이 없으면 결합값을 일부러 맞지 않게 넣어 백링크가 거부되게 한다(동의 없는 발급은 막혀야 한다).
// 인가 트랜잭션(RPL-448 R7 MAJOR-02): 시작 → 동의 고정 → 발급 예약을 저장소 API로 거친 뒤에만 백링크가 통과한다.
// 동의 기록이 없으면 고정이 실패하므로 예약 값은 맞지 않는 값으로 두고, 백링크는 fail-closed로 거부된다.
// 기록이 있으면 시작 → 고정 → 발급 예약을 저장소 API로 거쳐 결합값을 돌려준다(백링크 전제, R7 MAJOR-02).
async function bindAuthTx(consentStore, rec) {
  const transactionId = `tx-asm-${crypto.randomUUID()}`;
  // RPL-447: 기록 시각(ms)을 인가 시작(ms)보다 확실히 앞으로 둔다. 판정은 시작 시각에서 10초(O-2)를 뺀 값과 비교한다.
  elapsedMs += 11_000;
  await consentStore.markAuthorizationStart({ transactionId, clientId: CLIENT_ID, startedAt: NOW(), expiresIn: 600 });
  const { epochAtStart } = await consentStore.getAuthorizationTransaction(transactionId);
  const pinned = await consentStore.pinAuthorizationBinding({ transactionId, accountId: ACCOUNT, clientId: CLIENT_ID, consentRef: rec.consentRef, consentedAt: rec.consentedAt, version: rec.consentVersion, epochAtStart });
  if (pinned.pinned !== true) throw new Error(`테스트 준비 실패: 동의 고정 ${pinned.reason}`);
  const claimed = await consentStore.claimAuthorizationIssue({ transactionId, accountId: ACCOUNT, clientId: CLIENT_ID, bound: { consentRef: rec.consentRef, consentedAt: rec.consentedAt, version: rec.consentVersion } });
  if (claimed.issued !== true) throw new Error(`테스트 준비 실패: 발급 예약 ${claimed.reason}`);
  return { consentRef: rec.consentRef, consentedAt: rec.consentedAt, version: rec.consentVersion, transactionId };
}

async function mintCode(service, consentStore = null) {
  const { provider } = service;
  const rec = consentStore ? await consentStore.get({ accountId: ACCOUNT, clientId: CLIENT_ID }) : undefined;
  // 기록이 없으면 결합값을 맞지 않게 두어 백링크가 거부되게 한다(동의 없는 발급은 막혀야 한다).
  const bound = rec ? await bindAuthTx(consentStore, rec) : { consentRef: "no-record", consentedAt: 0, version: "no-record", transactionId: `tx-asm-${crypto.randomUUID()}` };
  const grant = new provider.Grant({ clientId: CLIENT_ID, accountId: ACCOUNT });
  grant.addResourceScope(RESOURCE, "mcp:read");
  const grantId = await grantConsentScope.run(bound, () => grant.save());
  const verifier = b64u(crypto.randomBytes(32));
  const challenge = b64u(crypto.createHash("sha256").update(verifier).digest());
  const code = new provider.AuthorizationCode({
    accountId: ACCOUNT, clientId: CLIENT_ID, grantId, redirectUri: CLAUDE_CALLBACK_URI, scope: "mcp:read",
    codeChallenge: challenge, codeChallengeMethod: "S256", resource: RESOURCE, sessionUid: `s-${crypto.randomUUID()}`,
  });
  // O472-R15-M01: 실제 경로는 재사용 판정이나 동의 고정이 버전·에폭을 요청 스냅샷에 남긴 뒤 코드를 쓴다. 이 도우미는 그 고정 값을 같은 방식으로 준다.
  const snapshot = new Map();
  if (rec && typeof rec.consentVersion === "string" && rec.consentVersion !== "") {
    snapshot.set(issuanceKey(ACCOUNT, CLIENT_ID), { version: rec.consentVersion, epoch: await consentStore.readClientEpoch(CLIENT_ID) });
  }
  return { code: await issuanceSnapshotScope.run(snapshot, () => code.save()), verifier };
}

async function seed(ddb) {
  ddb.rawPut(STATUS, { accountId: ACCOUNT, accountStatus: "ACTIVE", devAiAccess: "GRANTED" });
}

// 발급 백링크 스텁: 실제 백링크처럼 같은 트랜잭션의 추가 항목(Grant 쓰기)을 함께 쓴다(R8 MAJOR).
const writingBacklink = (ddb, cmds, consentedAt) => async ({ extraItems = [] }) => {
  // 실제 백링크가 돌려주는 근거 동의 시각을 Grant 항목에 함께 남긴다.
  const items = extraItems.map((t) => ({ Put: { ...t.Put, Item: { ...t.Put.Item, consentedAt } } }));
  await ddb.client.send(new cmds.TransactWriteCommand({ TransactItems: items }));
  return { consentedAt };
};

describe("환경변수 검사 (기본값 없음, fail-closed)", () => {
  test("필수 설정이 하나라도 없으면 null이다", () => {
    for (const key of Object.values(OAUTH_ENV_NAMES)) {
      const env = { ...fullEnv, [key]: undefined };
      assert.equal(readOAuthEnv(env), null, key);
    }
  });

  test("발급자·리소스가 https가 아니거나 자격 증명이 있으면 null이다", () => {
    assert.equal(readOAuthEnv({ ...fullEnv, [OAUTH_ENV_NAMES.issuer]: "http://auth.example.test" }), null);
    assert.equal(readOAuthEnv({ ...fullEnv, [OAUTH_ENV_NAMES.resourceId]: "https://u:p@mcp.example.test/mcp" }), null);
  });

  test("완전한 설정이면 설정 객체를 돌려준다", () => {
    const cfg = readOAuthEnv(fullEnv);
    assert.equal(cfg.issuer, ISSUER);
    assert.equal(cfg.clientId, CLIENT_ID);
  });
});

describe("fail-closed: 조립이 안 되면 모든 요청은 503이다 (던지지 않는다)", () => {
  const ddbFor = () => newDynamo();

  test("설정이 없으면 503이고 응답에 설정 값이 없다", async () => {
    const ddb = ddbFor();
    const { handler, service } = await assembleOAuthLambda({}, { getParameter: parameterStore(), dynamoClient: ddb.client, commands, syncState: () => "synced" });
    assert.equal(service, null);
    const res = await handler(fnEvent({ method: "GET", rawPath: "/.well-known/oauth-authorization-server" }));
    assert.equal(res.statusCode, 503);
    assert.equal(res.body.includes(ISSUER), false);
  });

  test("Parameter 읽기가 실패하면 503이다", async () => {
    const ddb = ddbFor();
    const { handler } = await assembleOAuthLambda(fullEnv, {
      getParameter: async () => { throw new Error("parameter unavailable"); },
      dynamoClient: ddb.client, commands, syncState: () => "synced",
    });
    const res = await handler(fnEvent({ rawPath: "/token" }));
    assert.equal(res.statusCode, 503);
  });

  test("저장소 스로틀이면 토큰 요청이 503 StorageUnavailable이다", async () => {
    const ddb = ddbFor();
    await seed(ddb);
    const throttled = {
      config: ddb.client.config,
      send: async () => { throw Object.assign(new Error("throttled"), { name: "ThrottlingException" }); },
    };
    const { handler } = await assembleOAuthLambda(fullEnv, { getParameter: parameterStore(), dynamoClient: throttled, commands, syncState: () => "synced" });
    const res = await form(handler, "/token", { grant_type: "authorization_code", code: "x", code_verifier: "y", redirect_uri: CLAUDE_CALLBACK_URI, client_id: CLIENT_ID, resource: RESOURCE });
    assert.equal(res.status, 503);
    assert.equal(res.body.error, "StorageUnavailable");
  });

  test("Identity Bridge(로그인) 주입이 없으면 interaction 경로는 503 LoginUnavailable이다", async () => {
    const ddb = ddbFor();
    const { handler } = await assembleOAuthLambda(fullEnv, { getParameter: parameterStore(), dynamoClient: ddb.client, commands, syncState: () => "synced" });
    const res = await handler(fnEvent({ method: "GET", rawPath: "/interaction/abc" }));
    assert.equal(res.statusCode, 503);
    assert.equal(JSON.parse(res.body).error, "LoginUnavailable");
  });
});

describe("정상 설정: 발급 → 갱신 → 폐기 통합 흐름 (모의 저장소)", () => {
  test("RT 1개 폐기 뒤 RT2는 거부되고, 같은 grant의 AT는 만료 전까지 살아 있으며, 동의 기록은 그대로다", async () => {
    const ddb = newDynamo();
    await seed(ddb);
    const syncState = () => "synced";
    const { handler, service, consentStore } = await assembleOAuthLambda(fullEnv, {
      getParameter: parameterStore(), dynamoClient: ddb.client, commands, syncState, now: NOW, nowMs,
    });
    assert.ok(service, "정상 설정이면 서비스가 조립된다");
    // 명시 동의 기록(로그인·동의 화면 없이 저장소에 직접 넣는다). 기록이 성공해야 refresh가 발급된다.
    const recorded = await consentStore.record({ accountId: ACCOUNT, clientId: CLIENT_ID, resource: RESOURCE, scope: "mcp:read", consentedAt: NOW(), consentRef: "ref-assembly-1" });
    assert.equal(recorded.written, true, "동의 기록이 저장돼야 한다");
    // grantIds(백링크)는 발급으로 바뀌는 것이 정상이므로 비교에서 뺀다. 나머지 동의 사실은 그대로여야 한다.
    const facts = async () => { const { grantIds, ...rest } = (await consentStore.get({ accountId: ACCOUNT, clientId: CLIENT_ID })) ?? {}; return JSON.stringify(rest); };
    const consentBefore = await facts();

    // 발급
    const { code, verifier } = await mintCode(service, consentStore);
    const issued = await form(handler, "/token", { grant_type: "authorization_code", code, code_verifier: verifier, redirect_uri: CLAUDE_CALLBACK_URI, client_id: CLIENT_ID, resource: RESOURCE });
    assert.equal(issued.status, 200);
    assert.ok(issued.body.access_token && issued.body.refresh_token);

    // 갱신(회전)
    const rotated = await form(handler, "/token", { grant_type: "refresh_token", refresh_token: issued.body.refresh_token, client_id: CLIENT_ID, resource: RESOURCE });
    assert.equal(rotated.status, 200);
    assert.ok(rotated.body.access_token && rotated.body.refresh_token);

    // RT2만 폐기
    const rv = await form(handler, "/revoke", { token: rotated.body.refresh_token, token_type_hint: "refresh_token", client_id: CLIENT_ID });
    assert.equal(rv.status, 200);

    // 폐기한 RT2는 거부된다
    const again = await form(handler, "/token", { grant_type: "refresh_token", refresh_token: rotated.body.refresh_token, client_id: CLIENT_ID, resource: RESOURCE });
    assert.equal(again.body.error, "invalid_grant");

    // 같은 grant의 AT 생존 확인은 아래 skip 테스트(#462 의존)로 분리한다. 이 PR은 master 기준이라 #462의 revocation 범위가 없다.

    // 동의 기록은 그대로다
    assert.equal(await facts(), consentBefore);
    const afterGrant = await consentStore.get({ accountId: ACCOUNT, clientId: CLIENT_ID });
    assert.ok(afterGrant.grantIds && afterGrant.grantIds.size >= 1, "발급한 grant가 동의 기록에 연결돼야 한다");
  });

  test("동의 기록이 없으면 refresh는 발급되지 않는다(명시 동의 필수, fail-closed)", async () => {
    const ddb = newDynamo();
    await seed(ddb);
    const { handler, service } = await assembleOAuthLambda(fullEnv, {
      getParameter: parameterStore(), dynamoClient: ddb.client, commands, syncState: () => "synced", now: NOW, nowMs,
    });
    // 변경: grant 발급은 동의 기록의 grantIds 백링크가 먼저 성공해야 한다. 동의 기록이 없으면 grant가 만들어지지 않아 코드도 토큰도 나오지 않는다(fail-closed).
    await assert.rejects(mintCode(service), /동의 기록 또는 인가 트랜잭션이 유효하지 않아 grant를 연결할 수 없다/); // R7 M02: 기록 없음도 조건 실패로 거부한다
    assert.equal(JSON.stringify(ddb.dump()).includes("Grant#"), false, "동의 없이 grant 항목이 만들어지지 않는다");
  });
});

describe("Origin 헤더가 있으면 403이다 (MCP 요청 검사와 같은 판정)", () => {
  test("Origin이 있는 토큰 요청은 403이고 토큰을 발급하지 않는다", async () => {
    const ddb = newDynamo();
    await seed(ddb);
    const { handler, service, consentStore } = await assembleOAuthLambda(fullEnv, {
      getParameter: parameterStore(), dynamoClient: ddb.client, commands, syncState: () => "synced", now: NOW, nowMs,
    });
    // 발급 백링크에 동의 기록이 필요하다(fail-closed). 기록은 코드 발급 준비용이다.
    await consentStore.record({ accountId: ACCOUNT, clientId: CLIENT_ID, resource: RESOURCE, scope: "mcp:read", consentedAt: NOW(), consentRef: "ref-origin-1" });
    const { code, verifier } = await mintCode(service, consentStore);
    const res = await handler(fnEvent({
      rawPath: "/token",
      headers: { "content-type": "application/x-www-form-urlencoded", origin: "https://evil.example.test" },
      body: new URLSearchParams({ grant_type: "authorization_code", code, code_verifier: verifier, redirect_uri: CLAUDE_CALLBACK_URI, client_id: CLIENT_ID, resource: RESOURCE }).toString(),
    }));
    assert.equal(res.statusCode, 403);
    assert.equal(res.body.includes("access_token"), false);
  });

  test("Origin이 있는 메타데이터 요청도 403이다", async () => {
    const ddb = newDynamo();
    const { handler } = await assembleOAuthLambda(fullEnv, {
      getParameter: parameterStore(), dynamoClient: ddb.client, commands, syncState: () => "synced",
    });
    const res = await handler(fnEvent({ method: "GET", rawPath: "/.well-known/oauth-protected-resource", headers: { origin: "https://evil.example.test" } }));
    assert.equal(res.statusCode, 403);
  });
});

describe("#462 의존 항목 (master 기준 PR에는 아직 없다. #462 머지 뒤 rebase하면 활성화한다)", () => {
  test("RT 1개 폐기 뒤 같은 grant의 AT는 만료 전까지 살아 있다(O472-R11-m01: skip 해제)", async () => {
    const ddb = newDynamo();
    await seed(ddb);
    const { handler, service, consentStore } = await assembleOAuthLambda(fullEnv, {
      getParameter: parameterStore(), dynamoClient: ddb.client, commands, syncState: () => "synced", now: NOW, nowMs,
    });
    await consentStore.record({ accountId: ACCOUNT, clientId: CLIENT_ID, resource: RESOURCE, scope: "mcp:read", consentedAt: NOW(), consentRef: "ref-skip-1" });
    const { code, verifier } = await mintCode(service, consentStore);
    const issued = await form(handler, "/token", { grant_type: "authorization_code", code, code_verifier: verifier, redirect_uri: CLAUDE_CALLBACK_URI, client_id: CLIENT_ID, resource: RESOURCE });
    const rotated = await form(handler, "/token", { grant_type: "refresh_token", refresh_token: issued.body.refresh_token, client_id: CLIENT_ID, resource: RESOURCE });
    await form(handler, "/revoke", { token: rotated.body.refresh_token, token_type_hint: "refresh_token", client_id: CLIENT_ID });
    assert.equal((await service.verifyAccess(rotated.body.access_token)).ok, true);
  });
});

describe("O472-R11-M02 · 정리가 끝나지 않은 뒤 같은 /revoke 재요청은 후속 RT까지 정리한다", () => {
  test("HTTP /revoke: 소비된 RT(폐기 요청 표식 있음)의 재요청이 후속 미소비 RT를 지우고 Grant·AT는 살린다", async () => {
    const ddb = newDynamo();
    await seed(ddb);
    const { handler, service, consentStore } = await assembleOAuthLambda(fullEnv, {
      getParameter: parameterStore(), dynamoClient: ddb.client, commands, syncState: () => "synced", now: NOW, nowMs,
    });
    await consentStore.record({ accountId: ACCOUNT, clientId: CLIENT_ID, resource: RESOURCE, scope: "mcp:read", consentedAt: NOW(), consentRef: "ref-r11-m02" });
    const { code, verifier } = await mintCode(service, consentStore);
    const issued = await form(handler, "/token", { grant_type: "authorization_code", code, code_verifier: verifier, redirect_uri: CLAUDE_CALLBACK_URI, client_id: CLIENT_ID, resource: RESOURCE });
    const rotated = await form(handler, "/token", { grant_type: "refresh_token", refresh_token: issued.body.refresh_token, client_id: CLIENT_ID, resource: RESOURCE });
    assert.equal(rotated.status, 200);
    // 첫 /revoke가 후속 RT 정리에 실패한 상태를 만든다: 소비된 RT(rt0)에 폐기 요청 표식이 남고, 후속 RT(rt1)는 아직 남아 있다.
    const rows = ddb.dump().filter((r) => r.table === TABLE && String(r.item.pk).startsWith("RefreshToken#"));
    const consumedRow = rows.find((r) => r.item.consumed !== undefined);
    const liveRow = rows.find((r) => r.item.consumed === undefined);
    assert.ok(consumedRow && liveRow, "회전으로 소비된 RT와 후속 RT가 있다");
    ddb.rawPut(TABLE, { ...consumedRow.item, revokeRequested: 1 });
    // 같은 /revoke 재요청(클라이언트가 가진 소비된 RT).
    const revoked = await form(handler, "/revoke", { token: issued.body.refresh_token, token_type_hint: "refresh_token", client_id: CLIENT_ID });
    assert.equal(revoked.status, 200);
    assert.equal(ddb.rawGet(TABLE, { pk: liveRow.item.pk }), undefined, "재요청이 후속 RT를 정리했다");
    assert.equal(ddb.rawGet(TABLE, { pk: consumedRow.item.pk })?.consumed !== undefined, true, "소비 기록은 보존된다");
    assert.equal((await service.verifyAccess(rotated.body.access_token)).ok, true, "기존 AT는 살아 있다");
  });
});

describe("NOT_RUN 표시 대상", () => {
  test.skip("NOT_RUN: /authorize → 로그인·동의 화면 → code 발급의 HTTP 흐름(Identity Bridge 연결 전)", () => {});
  test.skip("NOT_RUN: 외부 MCP 클라이언트의 Origin 판정(request-guard)과 OAuth Lambda 판정이 같은 요청에서 같은 결과인지는 실제 요청 경로 통합으로 검증하지 않았다. Origin 403 자체는 위 테스트에서 검증한다", () => {});
});

// 연결 해제 허용 계정 값(RPL-447). 운영자가 만드는 방법과 같게 여기서 따로 계산한다(서버 함수를 빌려 쓰지 않는다).
const allowHash = (accountId) => crypto.createHash("sha256").update(`devai-disconnect-allow-v1:${accountId}`, "utf8").digest("hex");
// 해제 경로 설정: 복귀 주소(FE)와 OAuth 호스트 origin, 허용 계정. 스위치는 켠다.
const DISCONNECT_RETURN_URL = "https://fe.example.test/disconnect/done";
const enabledEnv = { ...fullEnv, OAUTH_DISCONNECT_ENABLED: "true", OAUTH_DISCONNECT_RETURN_URL: DISCONNECT_RETURN_URL, OAUTH_ORIGIN: ISSUER, OAUTH_DISCONNECT_ALLOWED_ACCOUNT_HASHES: allowHash(ACCOUNT) };
const sendEvent = (handler, { method = "GET", rawPath = "/disconnect/start", rawQueryString = "", headers = {}, body = "" } = {}) => handler({
  rawPath, rawQueryString, headers, body, isBase64Encoded: false,
  requestContext: { http: { method, sourceIp: "203.0.113.40" } },
});
const VALID_NONCE = "A".repeat(43);
const startQs = (extra = "") => `clientId=${CLIENT_ID}&disconnectKey=k1${extra}`;

describe("연결 해제 경로 (기능 스위치 OAUTH_DISCONNECT_ENABLED, 기본 OFF)", () => {
  test("스위치가 꺼져 있으면 start·consume 모두 주입이 있어도 503이다", async () => {
    const ddb = newDynamo();
    let called = false;
    const disconnectHandoff = { consume: async () => { called = true; return { ok: false }; } };
    const { handler } = await assembleOAuthLambda({ ...fullEnv, OAUTH_ORIGIN: ISSUER }, { getParameter: parameterStore(), dynamoClient: ddb.client, commands, syncState: () => "synced", disconnectHandoff });
    const start = await sendEvent(handler, { rawQueryString: startQs() });
    const consume = await sendEvent(handler, { method: "POST", rawPath: "/disconnect/consume", body: "{}", headers: { origin: ISSUER } });
    assert.equal(start.statusCode, 503);
    assert.equal(consume.statusCode, 503);
    assert.equal(called, false);
  });

  test("스위치가 켜져도 핸드오프 주입이 없으면 consume은 503이다", async () => {
    const ddb = newDynamo();
    const { handler } = await assembleOAuthLambda(enabledEnv, { getParameter: parameterStore(), dynamoClient: ddb.client, commands, syncState: () => "synced" });
    const consume = await sendEvent(handler, { method: "POST", rawPath: "/disconnect/consume", body: "{}", headers: { origin: ISSUER } });
    assert.equal(consume.statusCode, 503);
  });

  test("복귀 주소가 설정되지 않으면 start는 503이다(fail-closed)", async () => {
    const ddb = newDynamo();
    const env = { ...enabledEnv };
    delete env.OAUTH_DISCONNECT_RETURN_URL;
    const { handler } = await assembleOAuthLambda(env, { getParameter: parameterStore(), dynamoClient: ddb.client, commands, syncState: () => "synced" });
    const r = await sendEvent(handler, { rawQueryString: startQs() });
    assert.equal(r.statusCode, 503);
  });

  test("잘못된 복귀 주소(query 포함)는 설정 실패로 보고 모든 경로를 503으로 닫는다", async () => {
    const ddb = newDynamo();
    const env = { ...enabledEnv, OAUTH_DISCONNECT_RETURN_URL: `${DISCONNECT_RETURN_URL}?x=1` };
    const { handler } = await assembleOAuthLambda(env, { getParameter: parameterStore(), dynamoClient: ddb.client, commands, syncState: () => "synced" });
    const r = await sendEvent(handler, { rawQueryString: startQs() });
    assert.equal(r.statusCode, 503);
  });
});

describe("연결 해제 start·consume 응답 헤더·로그·메서드·Origin (라운드 8·9)", () => {
  const DISCONNECT_KEY = "rpl448-secret-looking-key-7f3a";

  test("start 303 응답은 Cache-Control: no-store와 Referrer-Policy: no-referrer를 붙인다", async () => {
    const ddb = newDynamo();
    const { handler } = await assembleOAuthLambda(enabledEnv, { getParameter: parameterStore(), dynamoClient: ddb.client, commands, syncState: () => "synced" });
    const r = await sendEvent(handler, { rawQueryString: startQs() });
    assert.equal(r.statusCode, 303);
    assert.equal(r.headers["cache-control"], "no-store");
    assert.equal(r.headers["referrer-policy"], "no-referrer");
    assert.ok(r.headers.location.startsWith(`${DISCONNECT_RETURN_URL}#`));
  });

  test("start 처리 중 console 출력에 disconnectKey 원문과 query 문자열이 없다(성공·400 경로 모두)", async () => {
    const ddb = newDynamo();
    const { handler } = await assembleOAuthLambda(enabledEnv, { getParameter: parameterStore(), dynamoClient: ddb.client, commands, syncState: () => "synced" });
    const captured = [];
    const methods = ["log", "info", "warn", "error", "debug"];
    const originals = methods.map((m) => console[m]);
    methods.forEach((m) => { console[m] = (...args) => captured.push(args.map(String).join(" ")); });
    let ok;
    let bad;
    try {
      ok = await sendEvent(handler, { rawQueryString: `clientId=${CLIENT_ID}&disconnectKey=${DISCONNECT_KEY}` });
      bad = await sendEvent(handler, { rawQueryString: `clientId=other&disconnectKey=${DISCONNECT_KEY}` });
    } finally {
      methods.forEach((m, i) => { console[m] = originals[i]; });
    }
    assert.equal(ok.statusCode, 303);
    assert.equal(bad.statusCode, 400);
    const sink = captured.join("\n");
    assert.equal(sink.includes(DISCONNECT_KEY), false, "disconnectKey 원문이 로그에 없다");
    assert.equal(sink.includes("disconnectKey="), false, "query 문자열이 로그에 없다");
  });

  test("POST /disconnect/start는 405다", async () => {
    const ddb = newDynamo();
    const { handler } = await assembleOAuthLambda(enabledEnv, { getParameter: parameterStore(), dynamoClient: ddb.client, commands, syncState: () => "synced" });
    const post = await sendEvent(handler, { method: "POST", rawQueryString: startQs() });
    assert.equal(post.statusCode, 405);
  });

  test("Origin: 외부 Origin은 start·consume 모두 403(origin_not_allowed)이다", async () => {
    const ddb = newDynamo();
    const { handler } = await assembleOAuthLambda(enabledEnv, { getParameter: parameterStore(), dynamoClient: ddb.client, commands, syncState: () => "synced" });
    const start = await sendEvent(handler, { rawQueryString: startQs(), headers: { origin: "https://evil.example.test" } });
    const consume = await sendEvent(handler, { method: "POST", rawPath: "/disconnect/consume", body: "{}", headers: { origin: "https://evil.example.test" } });
    assert.equal(start.statusCode, 403);
    assert.equal(consume.statusCode, 403);
    assert.equal(JSON.parse(consume.body).error, "origin_not_allowed");
  });

  test("Origin: 자기 Origin(OAUTH_ORIGIN)의 POST consume은 허용된다(Origin 판정 통과 후 쿠키 검사에서 거부)", async () => {
    const ddb = newDynamo();
    let called = false;
    const disconnectHandoff = { consume: async () => { called = true; return { ok: false }; } };
    const { handler } = await assembleOAuthLambda(enabledEnv, { getParameter: parameterStore(), dynamoClient: ddb.client, commands, syncState: () => "synced", disconnectHandoff });
    const r = await sendEvent(handler, { method: "POST", rawPath: "/disconnect/consume", body: JSON.stringify({ nonce: VALID_NONCE, interactionUid: "x".repeat(43) }), headers: { origin: ISSUER } });
    assert.equal(r.statusCode, 403);
    assert.equal(JSON.parse(r.body).error, "disconnect_denied");
    assert.equal(called, false);
  });

  test("Origin 없는 POST consume은 403이다(origin_not_allowed)", async () => {
    const ddb = newDynamo();
    const disconnectHandoff = { consume: async () => ({ ok: false }) };
    const { handler } = await assembleOAuthLambda(enabledEnv, { getParameter: parameterStore(), dynamoClient: ddb.client, commands, syncState: () => "synced", disconnectHandoff });
    const r = await sendEvent(handler, { method: "POST", rawPath: "/disconnect/consume", body: "{}" });
    assert.equal(r.statusCode, 403);
    assert.equal(JSON.parse(r.body).error, "origin_not_allowed");
  });

  test("nonce 형식이 틀리면 consume은 400이다", async () => {
    const ddb = newDynamo();
    const disconnectHandoff = { consume: async () => ({ ok: false }) };
    const { handler } = await assembleOAuthLambda(enabledEnv, { getParameter: parameterStore(), dynamoClient: ddb.client, commands, syncState: () => "synced", disconnectHandoff });
    const r = await sendEvent(handler, { method: "POST", rawPath: "/disconnect/consume", body: JSON.stringify({ nonce: "test-only-nonce-0001", interactionUid: "x".repeat(43) }), headers: { origin: ISSUER } });
    assert.equal(r.statusCode, 400);
  });
});

describe("해제 완료 페이지 GET /disconnect/consume (정적 HTML, CSP, 상태 표시)", () => {
  test("헤더: CSP(script는 해시만, default-src 'self', frame-ancestors 'none'), no-referrer, no-store", async () => {
    const ddb = newDynamo();
    const { handler } = await assembleOAuthLambda(enabledEnv, { getParameter: parameterStore(), dynamoClient: ddb.client, commands, syncState: () => "synced", disconnectHandoff: { consume: async () => ({ ok: false }) } });
    const r = await sendEvent(handler, { method: "GET", rawPath: "/disconnect/consume" });
    assert.equal(r.statusCode, 200);
    assert.equal(r.headers["cache-control"], "no-store");
    assert.equal(r.headers["referrer-policy"], "no-referrer");
    assert.match(r.headers["content-type"], /^text\/html/);
    const csp = r.headers["content-security-policy"];
    assert.ok(csp.includes("default-src 'self'"));
    assert.ok(csp.includes("frame-ancestors 'none'"));
    assert.equal(/script-src[^;]*'unsafe-inline'/.test(csp), false);
    const script = r.body.match(/<script>([\s\S]*?)<\/script>/)[1];
    const hash = `sha256-${crypto.createHash("sha256").update(script, "utf8").digest("base64")}`;
    assert.ok(csp.includes(`script-src '${hash}'`), "CSP 해시가 인라인 스크립트와 일치한다");
  });

  test("GET 페이지는 스위치가 꺼지면 503이다", async () => {
    const ddb = newDynamo();
    const { handler } = await assembleOAuthLambda(fullEnv, { getParameter: parameterStore(), dynamoClient: ddb.client, commands, syncState: () => "synced" });
    const r = await sendEvent(handler, { method: "GET", rawPath: "/disconnect/consume" });
    assert.equal(r.statusCode, 503);
  });

  test("스크립트: fragment를 읽고 지운 뒤 같은 origin으로 한 번 POST하며, 완료는 status=completed일 때만 표시한다", async () => {
    const html = DISCONNECT_PAGE_HTML;
    const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
    const run = async ({ hash, fetchImpl }) => {
      const calls = [];
      const replaced = [];
      const status = { textContent: "진행 중" };
      const doc = { getElementById: () => status };
      const loc = { hash, pathname: "/disconnect/consume" };
      const hist = { replaceState: (...a) => replaced.push(a) };
      const fetchStub = async (url, opts) => { calls.push({ url, opts }); return fetchImpl(); };
      const ctx = { document: doc, location: loc, history: hist, fetch: fetchStub, URLSearchParams, console, setTimeout: () => 0, clearTimeout: () => {} };
      vm.runInNewContext(script, ctx);
      await new Promise((resolve) => setImmediate(resolve)); // 마이크로태스크 체인 소진
      return { text: status.textContent, calls, replaced };
    };
    const frag = `#nonce=${VALID_NONCE}&interactionUid=${"B".repeat(43)}`;
    const ok = await run({ hash: frag, fetchImpl: async () => ({ ok: true, json: async () => ({ status: "completed", disconnectId: "d" }) }) });
    assert.equal(ok.text, "완료");
    assert.equal(ok.calls.length, 1);
    assert.equal(ok.calls[0].url, "/disconnect/consume");
    assert.equal(ok.calls[0].opts.method, "POST");
    assert.equal(ok.calls[0].opts.credentials, "same-origin");
    assert.deepEqual(ok.replaced[0], [null, "", "/disconnect/consume"], "fragment를 지운다");
    const inc = await run({ hash: frag, fetchImpl: async () => ({ ok: true, json: async () => ({ status: "incomplete" }) }) });
    assert.equal(inc.text, "미완료");
    const bad = await run({ hash: frag, fetchImpl: async () => ({ ok: false, json: async () => ({ status: "completed" }) }) });
    assert.equal(bad.text, "미완료", "HTTP 오류 응답은 완료가 아니다");
    const net = await run({ hash: frag, fetchImpl: async () => { throw new Error("offline"); } });
    assert.equal(net.text, "미완료");
    const none = await run({ hash: "", fetchImpl: async () => { throw new Error("must not call"); } });
    assert.equal(none.text, "미완료");
    assert.equal(none.calls.length, 0, "값이 없으면 요청을 보내지 않는다");
  });
});

// ---- 라운드 10 · Origin 정책과 해제 경로의 부작용 경계 ----

describe("OAUTH_ORIGIN 정책: 설정값만 쓰고, 정확히 같은 Origin의 POST consume만 허용한다", () => {
  const enabledWithOrigin = (origin) => ({ ...enabledEnv, OAUTH_ORIGIN: origin });
  const consumeBody = JSON.stringify({ nonce: "A".repeat(43), interactionUid: "B".repeat(43) });
  // 정책 검사가 통과했는지만 본다: 통과하면 쿠키 검사에서 disconnect_denied가 나온다.
  const passedOriginCheck = (r) => JSON.parse(r.body).error !== "origin_not_allowed" && JSON.parse(r.body).error !== "origin_config_invalid";

  async function consumeWith(origin, { env = enabledEnv, headers = {} } = {}) {
    const ddb = newDynamo();
    const disconnectHandoff = { consume: async () => ({ ok: false }) };
    const { handler } = await assembleOAuthLambda(env, { getParameter: parameterStore(), dynamoClient: ddb.client, commands, syncState: () => "synced", disconnectHandoff });
    const h = origin === undefined ? headers : { ...headers, origin };
    return sendEvent(handler, { method: "POST", rawPath: "/disconnect/consume", body: consumeBody, headers: h });
  }

  test("정확히 같은 Origin은 허용된다(정책 통과, 이후 쿠키 검사에서 거부)", async () => {
    const r = await consumeWith(ISSUER);
    assert.equal(r.statusCode, 403);
    assert.equal(JSON.parse(r.body).error, "disconnect_denied");
    assert.equal(passedOriginCheck(r), true);
  });

  test("null Origin은 403이다", async () => {
    const r = await consumeWith("null");
    assert.equal(r.statusCode, 403);
    assert.equal(JSON.parse(r.body).error, "origin_not_allowed");
  });

  test("대소문자·포트·후행 슬래시가 다른 변형은 모두 403이다", async () => {
    for (const variant of ["https://AUTH.example.test", "https://auth.example.test:443", "https://auth.example.test:8443", `${ISSUER}/`, "http://auth.example.test"]) {
      const r = await consumeWith(variant);
      assert.equal(r.statusCode, 403, variant);
      assert.equal(JSON.parse(r.body).error, "origin_not_allowed", variant);
    }
  });

  test("Origin 헤더가 없으면 403이다(Host 헤더로 대신하지 않는다)", async () => {
    const r = await consumeWith(undefined, { headers: { host: "auth.example.test" } });
    assert.equal(r.statusCode, 403);
    assert.equal(JSON.parse(r.body).error, "origin_not_allowed");
  });

  test("X-Forwarded-Host가 같아도 Origin이 다르면 403이다", async () => {
    const r = await consumeWith("https://evil.example.test", { headers: { "x-forwarded-host": "auth.example.test" } });
    assert.equal(r.statusCode, 403);
  });

  test("OAUTH_ORIGIN 형식이 틀리면(후행 슬래시, http, 경로) 모든 요청이 403이다(설정 오류)", async () => {
    for (const bad of [`${ISSUER}/`, "http://auth.example.test", "https://auth.example.test/path"]) {
      const ddb = newDynamo();
      const { handler } = await assembleOAuthLambda(enabledWithOrigin(bad), { getParameter: parameterStore(), dynamoClient: ddb.client, commands, syncState: () => "synced" });
      const r = await sendEvent(handler, { method: "GET", rawPath: "/.well-known/oauth-protected-resource" });
      assert.equal(r.statusCode, 403, bad);
      assert.equal(JSON.parse(r.body).error, "origin_config_invalid", bad);
    }
  });

  test("CORS: 허용 경로의 POST consume 응답에도, 거부 응답에도 access-control 헤더가 없다", async () => {
    const allowed = await consumeWith(ISSUER);
    const denied = await consumeWith("https://evil.example.test");
    for (const r of [allowed, denied]) {
      assert.equal(Object.keys(r.headers).some((k) => k.toLowerCase().startsWith("access-control-")), false);
    }
  });

  test("CORS: OPTIONS preflight는 허용되지 않는다(200이거나 CORS 헤더를 주지 않는다)", async () => {
    const ddb = newDynamo();
    const { handler } = await assembleOAuthLambda(enabledEnv, { getParameter: parameterStore(), dynamoClient: ddb.client, commands, syncState: () => "synced", disconnectHandoff: { consume: async () => ({ ok: false }) } });
    for (const headers of [{ origin: ISSUER }, {}]) {
      const r = await sendEvent(handler, { method: "OPTIONS", rawPath: "/disconnect/consume", headers });
      assert.equal(Object.keys(r.headers ?? {}).some((k) => k.toLowerCase().startsWith("access-control-")), false);
      assert.notEqual(r.statusCode, 200, "preflight를 성공으로 응답하지 않는다");
    }
  });
});

describe("GET start·consume 페이지는 해제·Family 폐기를 하지 않는다", () => {
  test("GET start: 핸드오프·폐기·해제 기록·동의 마커를 건드리지 않는다(시작 interaction만 쓴다)", async () => {
    const ddb = newDynamo();
    let handoffCalls = 0;
    const disconnectHandoff = { consume: async () => { handoffCalls += 1; return { ok: false }; } };
    const { handler } = await assembleOAuthLambda(enabledEnv, { getParameter: parameterStore(), dynamoClient: ddb.client, commands, syncState: () => "synced", disconnectHandoff });
    const r = await sendEvent(handler, { rawQueryString: startQs() });
    assert.equal(r.statusCode, 303);
    assert.equal(handoffCalls, 0);
    const rows = ddb.dump();
    assert.equal(rows.some((row) => String(row.key.pk ?? "").startsWith("DisconnectOp#")), false, "해제 매핑을 만들지 않는다");
    assert.equal(rows.some((row) => row.item?.disconnectedAt !== undefined), false, "동의 해제 마커를 쓰지 않는다");
    assert.equal(rows.some((row) => row.item?.revoked === true), false, "Grant를 폐기하지 않는다");
  });

  test("GET consume 페이지: 아무 저장소도 쓰지 않고 핸드오프도 부르지 않는다", async () => {
    const ddb = newDynamo();
    let handoffCalls = 0;
    const before = ddb.dump().length;
    const disconnectHandoff = { consume: async () => { handoffCalls += 1; return { ok: false }; } };
    const { handler } = await assembleOAuthLambda(enabledEnv, { getParameter: parameterStore(), dynamoClient: ddb.client, commands, syncState: () => "synced", disconnectHandoff });
    const r = await sendEvent(handler, { method: "GET", rawPath: "/disconnect/consume", rawQueryString: "nonce=x" });
    assert.equal(r.statusCode, 200);
    assert.equal(handoffCalls, 0);
    assert.equal(ddb.dump().length, before, "페이지 응답은 저장소를 건드리지 않는다");
  });
});

describe("라운드 11 · Grant 부재 확인 뒤 토큰은 쓰거나 쓸 수 없다(oidc-provider 실제 경로)", () => {
  test("해제 완료(Grant 부재 확인) 뒤 refresh와 access 검증이 모두 거부된다", async () => {
    const ddb = newDynamo();
    await seed(ddb);
    const { handler, service, consentStore } = await assembleOAuthLambda(fullEnv, { getParameter: parameterStore(), dynamoClient: ddb.client, commands, syncState: () => "synced", now: NOW, nowMs });
    assert.ok(service);
    await consentStore.record({ accountId: ACCOUNT, clientId: CLIENT_ID, resource: RESOURCE, scope: "mcp:read", consentedAt: NOW(), consentRef: "ref-absent-1" });
    const { code, verifier } = await mintCode(service, consentStore);
    const issued = await form(handler, "/token", { grant_type: "authorization_code", code, code_verifier: verifier, redirect_uri: CLAUDE_CALLBACK_URI, client_id: CLIENT_ID, resource: RESOURCE });
    assert.equal(issued.status, 200);
    const accessToken = issued.body.access_token;
    const refreshToken = issued.body.refresh_token;
    assert.equal((await service.verifyAccess(accessToken)).ok, true, "전제: 발급 직후 access는 유효");

    // Grant 항목을 지워 부재 상태를 만든다(TTL 경과 또는 쓰기 실패와 같은 결과).
    const grantRows = ddb.dump().filter((row) => row.table === TABLE && String(row.item?.pk ?? "").startsWith("Grant#"));
    assert.equal(grantRows.length, 1);
    ddb.rawDelete(TABLE, { pk: grantRows[0].item.pk });

    // 해제 완료 판정: 마커 + 열거 + ConsistentRead 부재 확인.
    const confirmRevoked = async (grantId) => {
      const out = await ddb.client.send(new commands.GetCommand({ TableName: TABLE, Key: { pk: `Grant#${grantId}` }, ConsistentRead: true }));
      return !out?.Item || out.Item.revoked === true;
    };
    const familyRevoke = createFamilyRevoke({
      enumerate: createBacklinkEnumerator({ client: ddb.client, commands, grantTable: TABLE, consentTable: CONSENT }),
      revokeGrant: async () => { throw new Error("부재 grant는 폐기 호출 대상이 아니다"); },
      confirmRevoked,
    });
    const disc = createDisconnectService({ consent: consentStore, familyRevoke, store: { client: ddb.client, commands, tableName: TABLE }, now: NOW, newId: () => "dx-absent" });
    const done = await disc.consume({ accountId: ACCOUNT, clientId: CLIENT_ID, disconnectKey: "k-absent" });
    assert.equal(done.status, "completed", "부재 확인과 마커가 모두 있으면 완료");

    // 부재 grant를 참조하는 토큰은 쓰이지 않는다.
    const refreshed = await form(handler, "/token", { grant_type: "refresh_token", refresh_token: refreshToken, client_id: CLIENT_ID, resource: RESOURCE });
    assert.notEqual(refreshed.status, 200, "refresh는 발급되지 않는다");
    assert.equal((await service.verifyAccess(accessToken)).ok, false, "access 검증은 거부된다");
  });
});

describe("RPL-447 · 연결 해제는 허용 계정만 처리한다", () => {
  const ALLOW = "OAUTH_DISCONNECT_ALLOWED_ACCOUNT_HASHES";
  const OTHER = allowHash("acct-assembly-other");
  const rowsOf = (ddb, prefix) => ddb.dump().filter((row) => String(row.item?.pk ?? "").startsWith(prefix)).map((row) => row.item);
  const guarded = (ddb) => JSON.stringify([rowsOf(ddb, "DisconnectOp#"), rowsOf(ddb, "Consent#"), rowsOf(ddb, "Grant#"), rowsOf(ddb, "RevokeRetry#")]);

  /** 동의·발급을 마친 계정 하나와, 그 계정의 해제 핸드오프를 준비한다. link: false면 연결하지 않는다. */
  async function connected(allow, { link = true } = {}) {
    const ddb = newDynamo();
    await seed(ddb);
    const env = { ...enabledEnv, [ALLOW]: allow };
    const handoffCalls = [];
    const disconnectHandoff = { consume: async (a) => { handoffCalls.push(a); return { ok: true, accountId: ACCOUNT, clientId: CLIENT_ID, disconnectKey: "k1" }; } };
    const asm = await assembleOAuthLambda(env, { getParameter: parameterStore(), dynamoClient: ddb.client, commands, syncState: () => "synced", now: NOW, nowMs, disconnectHandoff });
    const connect = async (ref) => {
      await asm.consentStore.record({ accountId: ACCOUNT, clientId: CLIENT_ID, resource: RESOURCE, scope: "mcp:read", consentedAt: NOW(), consentRef: ref });
      const { code, verifier } = await mintCode(asm.service, asm.consentStore);
      return form(asm.handler, "/token", { grant_type: "authorization_code", code, code_verifier: verifier, redirect_uri: CLAUDE_CALLBACK_URI, client_id: CLIENT_ID, resource: RESOURCE });
    };
    const disconnect = async (extraBody = {}) => {
      const start = await sendEvent(asm.handler, { rawQueryString: startQs() });
      assert.equal(start.statusCode, 303);
      const interactionUid = new URLSearchParams(new URL(start.headers.location).hash.slice(1)).get("interactionUid");
      const cookie = start.cookies[0].split(";")[0];
      return sendEvent(asm.handler, { method: "POST", rawPath: "/disconnect/consume", headers: { origin: ISSUER, cookie }, body: JSON.stringify({ nonce: VALID_NONCE, interactionUid, ...extraBody }) });
    };
    const issued = link ? await connect("ref-allow-1") : undefined;
    if (link) assert.equal(issued.status, 200, "전제: 연결이 돼 있다");
    return { ...asm, ddb, issued, connect, disconnect, handoffCalls };
  }

  test("허용 계정(목록의 두 번째 값, 단독 all)은 해제가 완료되고 토큰이 막힌다", async () => {
    for (const allow of [`${OTHER},${allowHash(ACCOUNT)}`, "all"]) {
      const c = await connected(allow);
      const r = await c.disconnect();
      assert.equal(r.statusCode, 200, r.body);
      assert.equal(JSON.parse(r.body).status, "completed");
      assert.equal(rowsOf(c.ddb, "DisconnectOp#").length, 1);
      assert.equal((await c.service.verifyAccess(c.issued.body.access_token)).ok, false);
    }
  });

  // RPL-619: 조립이 발급 이력 테이블을 동의 저장소에 넘겨야 통과한다(넘기지 않으면 부재를 확인하지 못해 incomplete다).
  test("연결 이력이 없는 허용 계정도 조립된 해제 경로에서 완료된다", async () => {
    const c = await connected(allowHash(ACCOUNT), { link: false });
    assert.deepEqual([rowsOf(c.ddb, "Consent#").length, rowsOf(c.ddb, "GrantHistory#").length], [0, 0], "전제: 연결 이력이 없다");
    const r = await c.disconnect();
    assert.equal(r.statusCode, 200, r.body);
    assert.equal(JSON.parse(r.body).status, "completed");
  });

  test("동의 기록이 사라진 뒤 바로 해제하면 미완료로 답하지만 이전 access·refresh는 거부된다", async () => {
    const c = await connected(allowHash(ACCOUNT));
    const table = c.ddb.dump().find((row) => String(row.item?.pk ?? "").startsWith("Consent#")).table;
    await c.ddb.client.send(new commands.DeleteCommand({ TableName: table, Key: { pk: rowsOf(c.ddb, "Consent#")[0].pk } }));
    const r = await c.disconnect();
    assert.notEqual(JSON.parse(r.body).status, "completed", r.body);
    assert.equal((await c.service.verifyAccess(c.issued.body.access_token)).ok, false);
    const refreshed = await form(c.handler, "/token", { grant_type: "refresh_token", refresh_token: c.issued.body.refresh_token, client_id: CLIENT_ID, resource: RESOURCE });
    assert.notEqual(refreshed.status, 200);
    await assert.rejects(c.connect("ref-allow-2"), "재동의는 거부된다");
    assert.equal(rowsOf(c.ddb, "Consent#")[0].consentedAt, undefined);
  });

  test("동의 기록이 사라진 뒤 다시 연결하고 해제하면 이전 access·refresh도 거부된다", async () => {
    const c = await connected(allowHash(ACCOUNT));
    const table = c.ddb.dump().find((row) => String(row.item?.pk ?? "").startsWith("Consent#")).table;
    await c.ddb.client.send(new commands.DeleteCommand({ TableName: table, Key: { pk: rowsOf(c.ddb, "Consent#")[0].pk } }));
    const second = await c.connect("ref-allow-2");
    assert.equal(second.status, 200, "다시 연결된다");
    const r = await c.disconnect();
    assert.equal(JSON.parse(r.body).status, "completed", r.body);
    for (const issued of [c.issued, second]) {
      assert.equal((await c.service.verifyAccess(issued.body.access_token)).ok, false);
      const refreshed = await form(c.handler, "/token", { grant_type: "refresh_token", refresh_token: issued.body.refresh_token, client_id: CLIENT_ID, resource: RESOURCE });
      assert.notEqual(refreshed.status, 200);
    }
  });

  test("목록 밖 계정은 503이고 해제 기록·동의·Grant를 쓰지 않으며, 기존 연결과 새 연결이 모두 된다", async () => {
    const c = await connected(OTHER);
    const before = guarded(c.ddb);
    // 본문에 허용 계정이나 다른 값을 실어도 판정은 핸드오프의 계정으로 한다.
    const r = await c.disconnect({ accountId: "acct-assembly-other" });
    assert.equal(r.statusCode, 503);
    assert.equal(JSON.parse(r.body).error, "DisconnectUnavailable");
    assert.deepEqual(r.cookies, [], "쿠키를 지우지 않는다");
    assert.equal(c.handoffCalls.length, 1, "전제: 핸드오프 소비까지는 갔다");
    assert.equal(guarded(c.ddb), before, "해제 기록·동의·Grant·재시도 표식이 바뀌었다");
    assert.equal(rowsOf(c.ddb, "DisconnectOp#").length, 0);
    assert.equal(r.body.includes(ACCOUNT) || r.body.includes(allowHash(ACCOUNT)), false, "응답에 계정 값이 없다");

    assert.equal((await c.service.verifyAccess(c.issued.body.access_token)).ok, true, "기존 access가 살아 있다");
    const refreshed = await form(c.handler, "/token", { grant_type: "refresh_token", refresh_token: c.issued.body.refresh_token, client_id: CLIENT_ID, resource: RESOURCE });
    assert.equal(refreshed.status, 200, "기존 refresh가 된다");
    const again = await c.connect("ref-allow-2");
    assert.equal(again.status, 200, "새로 연결할 수 있다");
    assert.equal((await c.service.verifyAccess(again.body.access_token)).ok, true);
  });

  const H = allowHash(ACCOUNT);
  const invalid = {
    "없음": undefined, "빈 값": "", "공백": " ", "계정 ID 원문": ACCOUNT, "대문자 해시": H.toUpperCase(), "짧은 해시": H.slice(1), "긴 해시": `${H}0`,
    "앞 공백": ` ${H}`, "쉼표 뒤 공백": `${H}, ${OTHER}`, "끝 쉼표": `${H},`, "빈 항목": `${H},,${OTHER}`, "줄바꿈": `${H}\n`, "일부만 틀림": `${H},x`,
    "all 뒤 해시": `all,${H}`, "해시 뒤 all": `${H},all`, "all 두 번": "all,all", "대문자 ALL": "ALL", "공백 all": " all",
  };
  for (const [label, value] of Object.entries(invalid)) {
    test(`허용 계정 값이 유효하지 않으면(${label}) 해제 세 경로만 503이고 토큰 경로는 열려 있다`, async () => {
      const ddb = newDynamo();
      let handoffCalls = 0;
      const disconnectHandoff = { consume: async () => { handoffCalls += 1; return { ok: false }; } };
      const { handler, service } = await assembleOAuthLambda({ ...enabledEnv, [ALLOW]: value }, { getParameter: parameterStore(), dynamoClient: ddb.client, commands, syncState: () => "synced", disconnectHandoff });
      assert.ok(service, "조립은 된다");
      const start = await sendEvent(handler, { rawQueryString: startQs() });
      const page = await sendEvent(handler, { rawPath: "/disconnect/consume" });
      const post = await sendEvent(handler, { method: "POST", rawPath: "/disconnect/consume", body: JSON.stringify({ nonce: VALID_NONCE, interactionUid: "B".repeat(43) }), headers: { origin: ISSUER } });
      for (const r of [start, page, post]) {
        assert.equal(r.statusCode, 503);
        assert.equal(JSON.parse(r.body).error, "DisconnectUnavailable");
      }
      assert.equal(handoffCalls, 0);
      assert.equal(ddb.dump().length, 0, "시작 기록도 남기지 않는다");
      const token = await form(handler, "/token", { grant_type: "refresh_token", refresh_token: "none", client_id: CLIENT_ID });
      assert.equal(token.status, 400);
      assert.equal(token.body.error, "invalid_grant", "토큰 경로가 평소처럼 응답한다");
    });
  }

  test("스위치가 true가 아니면 허용 계정 값과 상관없이 세 경로가 503이다", async () => {
    for (const enabled of [undefined, "false"]) {
      for (const allow of [undefined, "all", H, "broken"]) {
        const ddb = newDynamo();
        const { handler } = await assembleOAuthLambda({ ...enabledEnv, OAUTH_DISCONNECT_ENABLED: enabled, [ALLOW]: allow }, { getParameter: parameterStore(), dynamoClient: ddb.client, commands, syncState: () => "synced", disconnectHandoff: { consume: async () => ({ ok: false }) } });
        for (const ev of [{ rawQueryString: startQs() }, { rawPath: "/disconnect/consume" }, { method: "POST", rawPath: "/disconnect/consume", body: "{}", headers: { origin: ISSUER } }]) {
          assert.equal((await sendEvent(handler, ev)).statusCode, 503);
        }
        assert.equal((await form(handler, "/token", { grant_type: "refresh_token", refresh_token: "none", client_id: CLIENT_ID })).body.error, "invalid_grant");
      }
    }
  });
});

describe("라운드 11 · 완료 페이지 '다시 시도' 링크(미완료일 때만, 설정값만)", () => {
  const RETURN = "https://fe.example.test/disconnect/done";
  const runPage = async (html, hash) => {
    const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
    const status = { textContent: "진행 중" };
    const link = { hidden: true, getAttribute: () => RETURN };
    const ctx = {
      document: { getElementById: (id) => (id === "status" ? status : id === "retry" ? link : null) },
      location: { hash, pathname: "/disconnect/consume" },
      history: { replaceState: () => {} },
      fetch: async () => ({ ok: true, json: async () => ({ status: ctx.__next }) }),
      URLSearchParams, console, setTimeout: () => 0, clearTimeout: () => {},
    };
    return { ctx, status, link, script };
  };
  const frag = `#nonce=${"A".repeat(43)}&interactionUid=${"B".repeat(43)}`;

  test("링크는 설정 복귀 주소로 만들고, fragment 없이 href에 넣는다", () => {
    const html = buildDisconnectPageHtml({ returnUrl: RETURN });
    assert.ok(html.includes(`href="${RETURN}#retry"`), "href는 설정 복귀 주소 + 고정 fragment #retry다");
    const href = html.match(/id="retry" href="([^"]+)"/)[1];
    assert.equal(new URL(href).hash, "#retry", "fragment는 정확히 #retry다");
    assert.equal(new URL(href).search, "", "query가 없다");
    assert.equal(html.includes("#interactionUid"), false);
    assert.equal(buildDisconnectPageHtml({}).includes('id="retry"'), false, "설정이 없으면 링크를 만들지 않는다");
  });

  test("링크 표시: 미완료일 때만 보이고, 완료·진행 중에는 숨겨진다", async () => {
    for (const [next, expectHidden] of [["completed", true], ["incomplete", false]]) {
      const { ctx, status, link, script } = await runPage(buildDisconnectPageHtml({ returnUrl: RETURN }), frag);
      ctx.__next = next;
      ctx.fetch = async () => ({ ok: true, json: async () => ({ status: next }) });
      vm.runInNewContext(script, ctx);
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(status.textContent, next === "completed" ? "완료" : "미완료");
      assert.equal(link.hidden, expectHidden, next);
    }
    const none = await runPage(buildDisconnectPageHtml({ returnUrl: RETURN }), "");
    vm.runInNewContext(none.script, none.ctx);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(none.status.textContent, "미완료");
    assert.equal(none.link.hidden, false, "값이 없어 미완료면 링크가 보인다");
    const inProgress = await runPage(buildDisconnectPageHtml({ returnUrl: RETURN }), frag);
    inProgress.ctx.fetch = () => new Promise(() => {});
    vm.runInNewContext(inProgress.script, inProgress.ctx);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(inProgress.status.textContent, "진행 중");
    assert.equal(inProgress.link.hidden, true, "진행 중에는 링크가 없다");
  });
});

describe("라운드 12 · 완료 페이지는 모든 경로를 완료 또는 미완료로 끝낸다(진행 중에 머물지 않는다)", () => {
  const frag = `#nonce=${"A".repeat(43)}&interactionUid=${"B".repeat(43)}`;
  const page = () => DISCONNECT_PAGE_HTML.match(/<script>([\s\S]*?)<\/script>/)[1];
  const harness = ({ fetchImpl, timers }) => {
    const status = { textContent: "진행 중" };
    const link = { hidden: true };
    const ctx = {
      document: { getElementById: (id) => (id === "status" ? status : id === "retry" ? link : null) },
      location: { hash: frag, pathname: "/disconnect/consume" },
      history: { replaceState: () => {} },
      fetch: fetchImpl, URLSearchParams, console,
      setTimeout: (fn) => { timers.push(fn); return timers.length; },
      clearTimeout: () => {},
    };
    return { ctx, status, link };
  };

  test("JSON 파싱 실패는 미완료다", async () => {
    const timers = [];
    const h = harness({ fetchImpl: async () => ({ ok: true, json: async () => { throw new SyntaxError("bad"); } }), timers });
    vm.runInNewContext(page(), h.ctx);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(h.status.textContent, "미완료");
    assert.equal(h.link.hidden, false);
  });

  test("응답이 오지 않으면 시간 초과로 미완료가 되고, 뒤늦은 완료 응답은 상태를 바꾸지 않는다", async () => {
    const timers = [];
    let resolveFetch;
    const h = harness({ fetchImpl: () => new Promise((resolve) => { resolveFetch = resolve; }), timers });
    vm.runInNewContext(page(), h.ctx);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(h.status.textContent, "진행 중", "시간 초과 전에는 진행 중이다");
    assert.equal(timers.length, 1, "시간 초과 타이머가 걸린다");
    timers[0](); // 시간 초과 발화
    assert.equal(h.status.textContent, "미완료");
    resolveFetch({ ok: true, json: async () => ({ status: "completed" }) }); // 뒤늦은 완료 응답
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(h.status.textContent, "미완료", "한 번 정한 상태는 바뀌지 않는다");
  });
});

describe("라운드 12 · 봉인 읽기 실패는 발급만 거부하고 폐기하지 않는다(MINOR)", () => {
  test("봉인 읽기 실패: 발급은 거부되지만 Grant는 폐기 표식이 없다", async () => {
    const ddb = createFakeDynamo({ schemas: { ["test-seal-read"]: Object.freeze(["pk"]) } });
    const adapter = createDynamoAdapterFactory({
      client: ddb.client, commands, tableName: "live-token-table", now: () => 100,
      grantBacklink: writingBacklink(ddb, commands, 100),
      grantSeal: async () => { throw new Error("timeout"); },
    })("Grant");
    await assert.rejects(adapter.upsert("g-seal-read", { accountId: ACCOUNT, clientId: CLIENT_ID, grantId: "g-seal-read" }, 3600));
    assert.equal(ddb.rawGet("live-token-table", { pk: "Grant#g-seal-read" }).revoked, undefined, "읽기 실패로는 폐기하지 않는다");
  });
});

describe("라운드 12 · oidc-provider 재사용 실행 확인: 같은 grantId 재저장", () => {
  test("provider.Grant.find로 불러와 save하면 같은 grantId로 저장되고, 같은 동의면 재저장이 허용된다", async () => {
    const ddb = newDynamo();
    await seed(ddb);
    const { service, consentStore } = await assembleOAuthLambda(fullEnv, { getParameter: parameterStore(), dynamoClient: ddb.client, commands, syncState: () => "synced", now: NOW, nowMs });
    const at = NOW();
    await consentStore.record({ accountId: ACCOUNT, clientId: CLIENT_ID, resource: RESOURCE, scope: "mcp:read", consentedAt: at, consentRef: "reuse-1" });
    const bound = await bindAuthTx(consentStore, await consentStore.get({ accountId: ACCOUNT, clientId: CLIENT_ID }));
    const first = new service.provider.Grant({ clientId: CLIENT_ID, accountId: ACCOUNT });
    first.addResourceScope(RESOURCE, "mcp:read");
    const grantId = await grantConsentScope.run(bound, () => first.save());
    const reloaded = await service.provider.Grant.find(grantId);
    assert.ok(reloaded, "기존 Grant를 찾는다");
    const again = await grantConsentScope.run(bound, () => reloaded.save());
    assert.equal(again, grantId, "같은 grantId로 재저장된다(details.grantId 재사용 경로)");
  });
});

// O472-R14-M03 · 의도 쓰기가 실패한 /revoke 뒤 경합 회전이 후속 RT를 만들면, 재요청은 거짓 성공(200 no-op)을 내지 않고 후속 RT를 지운다.
describe("O472-R14-M03 · 의도 쓰기 실패 → 경합 회전 → /revoke 재요청: 후속 RT가 살아 있는데 성공을 내지 않는다", () => {
  test("HTTP /revoke: 첫 요청의 의도 쓰기가 실패하고 그 사이 회전이 후속 RT를 만들면, 재요청이 후속 RT를 지우고 200을 낸다", async () => {
    const ddb = newDynamo();
    await seed(ddb);
    const { handler, service, consentStore } = await assembleOAuthLambda(fullEnv, {
      getParameter: parameterStore(), dynamoClient: ddb.client, commands, syncState: () => "synced", now: NOW, nowMs,
    });
    await consentStore.record({ accountId: ACCOUNT, clientId: CLIENT_ID, resource: RESOURCE, scope: "mcp:read", consentedAt: NOW(), consentRef: "ref-r14-m03" });
    const { code, verifier } = await mintCode(service, consentStore);
    const issued = await form(handler, "/token", { grant_type: "authorization_code", code, code_verifier: verifier, redirect_uri: CLAUDE_CALLBACK_URI, client_id: CLIENT_ID, resource: RESOURCE });
    const rt0 = issued.body.refresh_token;
    const rt0Pk = ddb.dump().find((r) => r.table === TABLE && String(r.item.pk).startsWith("RefreshToken#") && r.item.consumed === undefined)?.item.pk;
    assert.ok(rt0Pk, "발급된 미소비 RT가 있다");
    // 첫 /revoke: 의도 쓰기 직전에 회전이 rt0를 소비해 후속 RT를 만들고, 의도 쓰기는 실패한다.
    let raced = false;
    let rotatedAccess = null;
    ddb.client.hook = async (name, input) => {
      // O472-R19: 의도는 확정 트랜잭션 안에 있으므로 주입 지점을 그 트랜잭션으로 옮긴다(불변식은 그대로).
      if (raced || !(name === "TransactWriteCommand" && input?.TransactItems?.some((i) => i.Update?.Key?.pk === rt0Pk && i.Update?.ExpressionAttributeNames?.["#rr"] === "revokeRequested"))) return;
      raced = true;
      const rot = await form(handler, "/token", { grant_type: "refresh_token", refresh_token: rt0, client_id: CLIENT_ID, resource: RESOURCE });
      assert.equal(rot.status, 200, "경합 회전은 성공한다");
      rotatedAccess = rot.body.access_token;
      throw new Error("intent write failed");
    };
    const first = await form(handler, "/revoke", { token: rt0, token_type_hint: "refresh_token", client_id: CLIENT_ID });
    ddb.client.hook = null;
    assert.equal(raced, true, "의도 쓰기 직전에 경합 회전이 실제로 끼어들었다");
    assert.notEqual(first.status, 200, "의도 쓰기가 실패한 첫 /revoke는 성공으로 답하지 않는다");
    const liveRows = () => ddb.dump().filter((r) => r.table === TABLE && String(r.item.pk).startsWith("RefreshToken#") && r.item.consumed === undefined);
    assert.equal(liveRows().length, 1, "경합으로 후속 RT가 하나 살아 있다");
    // 같은 /revoke 재요청(클라이언트가 가진 소비된 RT).
    const retry = await form(handler, "/revoke", { token: rt0, token_type_hint: "refresh_token", client_id: CLIENT_ID });
    assert.equal(retry.status, 200);
    assert.equal(liveRows().length, 0, "재요청은 후속 RT를 지워 거짓 성공을 내지 않는다");
    assert.equal(ddb.dump().find((r) => r.table === TABLE && String(r.item.pk).startsWith("Grant#"))?.item.revoked, undefined, "정상 /revoke는 grant를 폐기하지 않는다(R10-m01)");
    assert.ok(rotatedAccess, "경합 회전이 AT를 발급했다");
  });
});

// O472-R15-REVOKE · 폐기 사슬 필수 검증(HTTP). Owner 결정 2026-12-17: 제시 RT와 같은 회전 사슬의 후속 RT만 폐기하고,
// 기존 AT·다른 Family·로그인 세션·Grant·동의는 유지한다. 성공은 사슬 폐기가 끝났을 때만 답한다(RFC 7009 멱등 응답은 유지).
describe("O472-R15-REVOKE · 폐기 사슬 필수 검증 (HTTP, 가짜 저장소)", () => {
  // 코드 교환으로 family 1개(RT·AT)를 만든다.
  async function issueFamily(service, handler, consentStore) {
    const { code, verifier } = await mintCode(service, consentStore);
    const issued = await form(handler, "/token", { grant_type: "authorization_code", code, code_verifier: verifier, redirect_uri: CLAUDE_CALLBACK_URI, client_id: CLIENT_ID, resource: RESOURCE });
    assert.equal(issued.status, 200, "코드 교환으로 family를 만든다");
    return { rt: issued.body.refresh_token, at: issued.body.access_token };
  }
  const refreshWith = (handler, rt) => form(handler, "/token", { grant_type: "refresh_token", refresh_token: rt, client_id: CLIENT_ID, resource: RESOURCE });
  const revokeWith = (handler, token, client = CLIENT_ID) => form(handler, "/revoke", { token, token_type_hint: "refresh_token", client_id: client });
  const rows = (ddb, prefix) => ddb.dump().filter((r) => r.table === TABLE && String(r.item.pk).startsWith(prefix));
  const liveRts = (ddb) => rows(ddb, "RefreshToken#").filter((r) => r.item.consumed === undefined);

  async function setupAssembly() {
    const ddb = newDynamo();
    await seed(ddb);
    const env = await assembleOAuthLambda(fullEnv, { getParameter: parameterStore(), dynamoClient: ddb.client, commands, syncState: () => "synced", now: NOW, nowMs });
    await env.consentStore.record({ accountId: ACCOUNT, clientId: CLIENT_ID, resource: RESOURCE, scope: "mcp:read", consentedAt: NOW(), consentRef: "ref-r15-rev" });
    return { ddb, ...env };
  }

  test("R15-R1 소비된 RT를 폐기하면 후속 RT까지 사슬이 닫혀 그 RT로 갱신할 수 없다", async () => {
    const { ddb, handler, service, consentStore } = await setupAssembly();
    const fam = await issueFamily(service, handler, consentStore);
    const rot = await refreshWith(handler, fam.rt);
    assert.equal(rot.status, 200);
    const rt1 = rot.body.refresh_token;
    assert.equal((await revokeWith(handler, fam.rt)).status, 200, "소비된 RT의 폐기는 성공으로 답한다");
    assert.equal(liveRts(ddb).length, 0, "후속 RT까지 사슬이 닫힌다");
    assert.notEqual((await refreshWith(handler, rt1)).status, 200, "후속 RT로는 갱신할 수 없다");
  });

  test("R15-R2 활성 RT를 직접 폐기하면 그 RT로 갱신할 수 없고, 기존 AT는 살아 있으며 Grant는 폐기되지 않는다", async () => {
    const { ddb, handler, service, consentStore } = await setupAssembly();
    const fam = await issueFamily(service, handler, consentStore);
    assert.equal((await revokeWith(handler, fam.rt)).status, 200);
    assert.notEqual((await refreshWith(handler, fam.rt)).status, 200, "폐기된 활성 RT로는 갱신할 수 없다");
    assert.equal((await service.verifyAccess(fam.at)).ok, true, "기존 AT는 살아 있다(Owner 결정: AT 유지)");
    const grants = rows(ddb, "Grant#");
    assert.ok(grants.length >= 1, "전제: Grant가 있다");
    assert.ok(grants.every((r) => r.item.revoked !== true), "Grant는 폐기되지 않는다");
  });

  test("R15-R3 같은 폐기 요청을 반복해도 응답이 같고 상태가 바뀌지 않는다(멱등)", async () => {
    const { ddb, handler, service, consentStore } = await setupAssembly();
    const fam = await issueFamily(service, handler, consentStore);
    const first = await revokeWith(handler, fam.rt);
    const second = await revokeWith(handler, fam.rt);
    const third = await revokeWith(handler, fam.rt);
    assert.equal(first.status, 200);
    assert.equal(second.status, 200);
    assert.equal(third.status, 200);
    assert.deepEqual(second.body, first.body, "응답 본문이 같다");
    assert.equal(liveRts(ddb).length, 0, "세 번째 뒤에도 살아 있는 RT가 없다");
  });

  test("R15-R4 다른 Family는 영향이 없다: 다른 RT는 계속 갱신되고, AT·Grant·동의 기록이 그대로다", async () => {
    const { ddb, handler, service, consentStore } = await setupAssembly();
    const famA = await issueFamily(service, handler, consentStore);
    await refreshWith(handler, famA.rt); // A: rt0 소비, rt1 후속
    const famB = await issueFamily(service, handler, consentStore);
    const consentRow = () => JSON.stringify(ddb.rawGet(CONSENT, { pk: consentKey(ACCOUNT, CLIENT_ID) }));
    const consentBefore = consentRow();
    const grantKeysBefore = rows(ddb, "Grant#").map((r) => r.item.pk).sort();
    assert.equal((await revokeWith(handler, famA.rt)).status, 200);
    assert.equal(liveRts(ddb).length, 1, "A의 후속 RT만 사라지고 B의 RT는 남는다");
    assert.equal((await service.verifyAccess(famB.at)).ok, true, "B의 AT는 살아 있다");
    assert.deepEqual(rows(ddb, "Grant#").map((r) => r.item.pk).sort(), grantKeysBefore, "Grant 목록이 그대로다");
    assert.ok(rows(ddb, "Grant#").every((r) => r.item.revoked !== true), "Grant가 폐기되지 않는다");
    assert.equal(consentRow(), consentBefore, "동의 기록은 그대로다");
    assert.equal((await refreshWith(handler, famB.rt)).status, 200, "B의 RT는 계속 갱신된다");
  });

  test("R15-R5 RFC 7009 특성 고정: 모르는 토큰의 /revoke는 기존과 같이 200으로 답하고 상태를 바꾸지 않는다", async () => {
    const { ddb, handler, service, consentStore } = await setupAssembly();
    const fam = await issueFamily(service, handler, consentStore);
    const before = liveRts(ddb).length;
    assert.equal((await revokeWith(handler, "unknown-token-r15-characterization")).status, 200);
    assert.equal(liveRts(ddb).length, before, "모르는 토큰 폐기는 기존 RT를 건드리지 않는다");
    assert.equal((await refreshWith(handler, fam.rt)).status, 200, "기존 RT는 그대로 갱신된다");
  });

  test("R15-R6 RFC 7009 특성 고정: 다른 client_id로 보낸 /revoke는 토큰을 지우지 않고 원래 클라이언트의 RT는 계속 갱신된다", async () => {
    const { ddb, handler, service, consentStore } = await setupAssembly();
    const fam = await issueFamily(service, handler, consentStore);
    const r = await revokeWith(handler, fam.rt, "some-other-client-r15");
    assert.equal(liveRts(ddb).length, 1, "다른 클라이언트의 폐기 요청은 RT를 지우지 않는다");
    assert.equal((await refreshWith(handler, fam.rt)).status, 200, "원래 클라이언트의 RT는 계속 갱신된다");
    assert.ok(r.status >= 200 && r.status < 500, `응답 상태를 기록한다(실제 ${r.status})`);
  });

  test("R15-R7 64홉 상한에 걸린 첫 /revoke는 성공으로 답하지 않고, 재시도하면 사슬 끝 RT까지 닫힌다", async () => {
    const { ddb, handler, service, consentStore } = await setupAssembly();
    const fam = await issueFamily(service, handler, consentStore);
    let cur = fam.rt;
    for (let i = 0; i < 70; i += 1) { // 실제 회전 70회: 소비 70개, 끝 RT 1개 → 상한(64홉) 초과
      const r = await refreshWith(handler, cur);
      assert.equal(r.status, 200, `회전 ${i + 1}`);
      cur = r.body.refresh_token;
    }
    const first = await revokeWith(handler, fam.rt);
    assert.notEqual(first.status, 200, "상한에서 멈춘 첫 요청은 성공으로 답하지 않는다");
    assert.equal(liveRts(ddb).length >= 1, true, "첫 요청 뒤에도 끝 RT가 남아 있다");
    // O472-R16-G01: 첫 /revoke가 실패한 뒤, 끝 RT로 갱신하면 거부되어야 한다(재시도 전 창).
    const tailRefresh = await refreshWith(handler, cur);
    assert.equal(tailRefresh.body.error, "invalid_grant", "실패한 폐기 뒤 끝 RT 갱신은 invalid_grant로 거부된다(O472-R16-G01)");
    const second = await revokeWith(handler, fam.rt);
    assert.equal(second.status, 200, "재시도는 멈춘 곳에서 끝낸다");
    assert.equal(liveRts(ddb).length, 0, "사슬 끝 RT까지 닫힌다");
    assert.notEqual((await refreshWith(handler, cur)).status, 200, "끝 RT로는 더 이상 갱신할 수 없다");
  });
});

// O472-R17 · 폐기 도중 실패 주입 → 재시도 사이 갱신 차단 → 재시도 완료 → 멱등(HTTP).
describe("O472-R17 · 폐기 도중 실패와 재시도 사이 갱신 차단 (HTTP)", () => {
  async function issueFamilyR17(service, handler, consentStore) {
    const { code, verifier } = await mintCode(service, consentStore);
    const issued = await form(handler, "/token", { grant_type: "authorization_code", code, code_verifier: verifier, redirect_uri: CLAUDE_CALLBACK_URI, client_id: CLIENT_ID, resource: RESOURCE });
    assert.equal(issued.status, 200);
    return issued.body.refresh_token;
  }
  const refreshR17 = (handler, rt) => form(handler, "/token", { grant_type: "refresh_token", refresh_token: rt, client_id: CLIENT_ID, resource: RESOURCE });
  const revokeR17 = (handler, token) => form(handler, "/revoke", { token, token_type_hint: "refresh_token", client_id: CLIENT_ID });
  const liveR17 = (ddb) => ddb.dump().filter((r) => r.table === TABLE && String(r.item.pk).startsWith("RefreshToken#") && r.item.consumed === undefined);

  test("R17-F1 폐기가 사슬 끝 삭제에서 실패하면: 재시도 전 끝 RT 갱신은 거부되고, 재시도는 끝까지 완료하며, 반복은 멱등이다", async () => {
    const ddb = newDynamo();
    await seed(ddb);
    const env = await assembleOAuthLambda(fullEnv, { getParameter: parameterStore(), dynamoClient: ddb.client, commands, syncState: () => "synced", now: NOW, nowMs });
    await env.consentStore.record({ accountId: ACCOUNT, clientId: CLIENT_ID, resource: RESOURCE, scope: "mcp:read", consentedAt: NOW(), consentRef: "ref-r17" });
    const { handler, service, consentStore } = env;
    const rt0 = await issueFamilyR17(service, handler, consentStore);
    let cur = rt0;
    for (let i = 0; i < 3; i += 1) { // rt0 → rt1 → rt2 → rt3(활성 끝 RT)
      const r = await refreshR17(handler, cur);
      assert.equal(r.status, 200, `회전 ${i + 1}`);
      cur = r.body.refresh_token;
    }
    const tailPk = liveR17(ddb)[0].item.pk;
    let injected = false;
    ddb.client.hook = async (name, input) => {
      if (!injected && name === "DeleteCommand" && input?.Key?.pk === tailPk) {
        injected = true;
        throw Object.assign(new Error("injected delete failure"), { name: "InternalServerError" });
      }
    };
    const first = await revokeR17(handler, rt0);
    assert.equal(injected, true, "전제: 끝 RT 삭제 단계에 실패를 주입했다");
    assert.notEqual(first.status, 200, "삭제 실패한 첫 요청은 성공으로 답하지 않는다");
    assert.equal((await refreshR17(handler, cur)).body.error, "invalid_grant", "재시도 전에도 끝 RT 갱신은 invalid_grant로 거부된다");
    ddb.client.hook = null;
    const second = await revokeR17(handler, rt0);
    assert.equal(second.status, 200, "재시도는 끝까지 완료한다");
    assert.equal(liveR17(ddb).length, 0, "살아 있는 RT가 없다");
    const third = await revokeR17(handler, rt0);
    assert.equal(third.status, 200, "완료 뒤 반복 요청도 성공이다(멱등)");
    assert.deepEqual(third.body, second.body, "응답 본문이 같다");
    assert.equal(liveR17(ddb).length, 0, "반복 뒤에도 상태가 바뀌지 않는다");
  });
});

// O472-R18 · chain 표식이 없는 legacy RT 행은 회전을 거부한다(fail-closed). grant와 다른 사슬은 그대로 남는다.
describe("O472-R18 · legacy RT 행(chain 표식 없음)의 회전은 거부되고 grant는 남는다 (HTTP)", () => {
  test("R18-L1 legacy 행을 회전하면 invalid_grant로 거부되고, 모든 grant와 다른 사슬의 RT는 그대로 남는다", async () => {
    const ddb = newDynamo();
    await seed(ddb);
    const env = await assembleOAuthLambda(fullEnv, { getParameter: parameterStore(), dynamoClient: ddb.client, commands, syncState: () => "synced", now: NOW, nowMs });
    await env.consentStore.record({ accountId: ACCOUNT, clientId: CLIENT_ID, resource: RESOURCE, scope: "mcp:read", consentedAt: NOW(), consentRef: "ref-r18" });
    const { handler, service, consentStore } = env;
    const issue = async () => {
      const { code, verifier } = await mintCode(service, consentStore);
      const r = await form(handler, "/token", { grant_type: "authorization_code", code, code_verifier: verifier, redirect_uri: CLAUDE_CALLBACK_URI, client_id: CLIENT_ID, resource: RESOURCE });
      assert.equal(r.status, 200, "코드 교환으로 사슬을 만든다");
      return r.body.refresh_token;
    };
    const legacyRt = await issue();
    const otherRt = await issue();
    const liveRows = () => ddb.dump().filter((r) => r.table === TABLE && String(r.item.pk).startsWith("RefreshToken#") && r.item.consumed === undefined);
    assert.equal(liveRows().length, 2, "전제: 살아 있는 RT가 2개");
    const legacyRow = { item: ddb.rawGet(TABLE, { pk: pkFor("RefreshToken", legacyRt) }) };
    assert.notEqual(legacyRow.item, undefined, "전제: 토큰에서 저장 행을 찾는다");
    const { chain: _drop, ...legacyItem } = legacyRow.item; // 수정 전 코드가 만든 행을 모사: chain 표식 없음
    ddb.rawPut(TABLE, legacyItem);
    const grantsBefore = ddb.dump().filter((r) => r.table === TABLE && String(r.item.pk).startsWith("Grant#")).map((r) => ({ pk: r.item.pk, revoked: r.item.revoked }));
    const refused = await form(handler, "/token", { grant_type: "refresh_token", refresh_token: legacyRt, client_id: CLIENT_ID, resource: RESOURCE });
    assert.equal(refused.status >= 400, true, "chain 표식이 없는 legacy RT는 회전할 수 없다");
    assert.equal(refused.body.error, "invalid_grant", "invalid_grant로 거부한다");
    const grantsAfter = ddb.dump().filter((r) => r.table === TABLE && String(r.item.pk).startsWith("Grant#")).map((r) => ({ pk: r.item.pk, revoked: r.item.revoked }));
    assert.deepEqual(grantsAfter, grantsBefore, "grant를 폐기하지 않는다(재사용 탐지 아님)");
    assert.equal(ddb.dump().find((r) => r.table === TABLE && r.item.pk === legacyRow.item.pk)?.item.consumed, undefined, "legacy 행은 소비되지 않는다");
    const other = await form(handler, "/token", { grant_type: "refresh_token", refresh_token: otherRt, client_id: CLIENT_ID, resource: RESOURCE });
    assert.equal(other.status, 200, "다른 사슬의 RT는 계속 갱신된다");
  });
});
