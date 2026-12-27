// 연결 해제 테스트 (RPL-448 2단계, 계약 §10.2.b). 메모리 가짜 저장소만 쓴다. AWS와 Identity를 호출하지 않는다.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { describe, test } from "node:test";
import { bindingHash, BIND_COOKIE_NAME } from "../oauth/bind.mjs";
import { createDisconnectService, createFamilyRevoke, disconnectOpKey } from "../oauth/disconnect.mjs";
import { createDisconnectConsume, createDisconnectStart, DISCONNECT_INTERACTION_PREFIX } from "../oauth/disconnect-flow.mjs";
import { createDynamoAdapterFactory, drainRevokeRetries, grantConsentScope, pkFor, revokeRetryPk, StorageUnavailableError } from "../oauth/dynamo-adapter.mjs";
import { authTxKey, createConsentStore, createGrantBacklink, grantIdsOf } from "../oauth/consent-store.mjs";
import { activeAccount, commands as fakeDynamoCommands, createFakeDynamo } from "./oauth/fake-dynamo.mjs";

class PutCommand { constructor(input) { this.input = input; } }
class GetCommand { constructor(input) { this.input = input; } }
class UpdateCommand { constructor(input) { this.input = input; } }
class DeleteCommand { constructor(input) { this.input = input; } }
const cmds = { PutCommand, GetCommand, UpdateCommand, DeleteCommand };
const ACCOUNT = "test-only-account-1";
const ACCOUNT2 = "test-only-account-2";
const CLIENT = "test-only-client";
const KEY = "test-only-disconnect-key";
const TABLE = "test-only-token-table";
const NOW = 1_800_000_000;
const SECRET = crypto.randomBytes(32).toString("base64url"); // 테스트용 bindSecret(쿠키로만 간다)
const UID = crypto.randomBytes(32).toString("base64url");
const NONCE = "A".repeat(43); // base64url 43자(계약 §10.2.b)
const RETURN_URL = "https://fe.example.test/disconnect/done";

/** 메모리 저장소. Put(조건 attribute_not_exists), Get(ConsistentRead), Update(해제 완료 전이), Delete만 지원한다. */
function memoryClient({ failGet = false } = {}) {
  const items = new Map();
  return {
    items,
    async send(cmd) {
      const { Key, Item } = cmd.input;
      if (cmd instanceof GetCommand) {
        if (failGet) throw new Error("boom");
        return { Item: items.get(Key?.pk) };
      }
      if (cmd instanceof PutCommand) {
        if (items.has(Item.pk)) { const e = new Error("exists"); e.name = "ConditionalCheckFailedException"; throw e; }
        items.set(Item.pk, structuredClone(Item));
        return {};
      }
      if (cmd instanceof UpdateCommand) {
        const cur = items.get(Key.pk);
        if (!cur || cur.status !== cmd.input.ExpressionAttributeValues[":incomplete"]) {
          const e = new Error("cond"); e.name = "ConditionalCheckFailedException"; throw e;
        }
        cur.status = cmd.input.ExpressionAttributeValues[":completed"];
        return {};
      }
      if (cmd instanceof DeleteCommand) { items.delete(Key.pk); return {}; }
      throw new Error("unexpected command");
    },
  };
}

/** 동의 저장소 가짜: 해제 마커 호출을 기록한다. */
function fakeConsent({ markerOk = true } = {}) {
  const calls = [];
  return { calls, disconnect: async (args) => { calls.push(args); return { markerOk, markerWritten: markerOk }; } };
}

/**
 * 계정·클라이언트의 grant 목록과 폐기 표식을 가진 가짜 Family.
 * createFamilyRevoke는 실제 구현을 쓴다. enumerate와 revoke/confirm만 가짜다.
 */
function fakeFamily({ enumerateProof = true, failRevokeIds = new Set(), onEnumerate } = {}) {
  const grants = [];
  const revoked = new Set();
  const revokeCalls = [];
  const enumerate = async ({ accountId, clientId }) => {
    if (onEnumerate) onEnumerate();
    if (!enumerateProof) return { complete: false, reason: "enumeration_proof_absent" };
    return { complete: true, grants: grants.filter((g) => g.accountId === accountId && g.clientId === clientId).map((g) => ({ grantId: g.grantId, consentedAt: g.consentedAt })) };
  };
  const familyRevoke = createFamilyRevoke({
    enumerate,
    revokeGrant: async (id) => { revokeCalls.push(id); if (failRevokeIds.has(id)) throw new Error("boom"); revoked.add(id); },
    confirmRevoked: async (id) => revoked.has(id),
  });
  return {
    grants, revoked, revokeCalls, failRevokeIds, familyRevoke,
    add: (accountId, clientId, grantId, consentedAt) => grants.push({ accountId, clientId, grantId, consentedAt }),
  };
}

function service({ client, consent, familyRevoke, clock }) {
  let n = 0;
  return createDisconnectService({
    consent, familyRevoke, store: { client, commands: cmds, tableName: TABLE }, now: () => clock.t, newId: () => `dx-${++n}`,
  });
}

describe("연결 해제 소비(서비스): completed는 Family 폐기 증명과 성공 뒤에만", () => {
  test("정상: 표식과 Family 폐기가 모두 성공하면 completed", async () => {
    const client = memoryClient(); const clock = { t: 1000 }; const fam = fakeFamily(); const consent = fakeConsent();
    fam.add(ACCOUNT, CLIENT, "g-1", 100);
    const r = await service({ client, consent, familyRevoke: fam.familyRevoke, clock }).consume({ accountId: ACCOUNT, clientId: CLIENT, disconnectKey: KEY });
    assert.equal(r.status, "completed");
    assert.equal(typeof r.disconnectId, "string");
    assert.ok(fam.revoked.has("g-1"));
    assert.deepEqual(consent.calls[0], { accountId: ACCOUNT, clientId: CLIENT, disconnectedAt: 1000, disconnectId: r.disconnectId });
  });

  test("열거 증명이 없으면(운영 열거기 부재, P3) incomplete이고 아무 grant도 폐기하지 않는다", async () => {
    const client = memoryClient(); const clock = { t: 1000 }; const fam = fakeFamily({ enumerateProof: false });
    fam.add(ACCOUNT, CLIENT, "g-1", 100);
    const r = await service({ client, consent: fakeConsent(), familyRevoke: fam.familyRevoke, clock }).consume({ accountId: ACCOUNT, clientId: CLIENT, disconnectKey: KEY });
    assert.equal(r.status, "incomplete");
    assert.equal(fam.revokeCalls.length, 0);
  });

  test("열거 증명이 있고 범위 안 grant가 0개면 completed", async () => {
    const client = memoryClient(); const clock = { t: 1000 };
    const r = await service({ client, consent: fakeConsent(), familyRevoke: fakeFamily().familyRevoke, clock }).consume({ accountId: ACCOUNT, clientId: CLIENT, disconnectKey: KEY });
    assert.equal(r.status, "completed");
  });

  test("부분 실패: 한 grant 폐기가 실패하면 incomplete이고 completed로 표시하지 않는다", async () => {
    const client = memoryClient(); const clock = { t: 1000 }; const fam = fakeFamily({ failRevokeIds: new Set(["g-2"]) });
    fam.add(ACCOUNT, CLIENT, "g-1", 100); fam.add(ACCOUNT, CLIENT, "g-2", 100);
    const r = await service({ client, consent: fakeConsent(), familyRevoke: fam.familyRevoke, clock }).consume({ accountId: ACCOUNT, clientId: CLIENT, disconnectKey: KEY });
    assert.equal(r.status, "incomplete");
    assert.ok(fam.revoked.has("g-1"));
    const rec = [...client.items.values()].find((v) => v.disconnectId === r.disconnectId);
    assert.equal(rec.status, "incomplete");
  });

  test("라운드 상한(3): 열거할 때마다 새 grant가 생기면 rounds_exhausted로 incomplete", async () => {
    const client = memoryClient(); const clock = { t: 1000 }; let seq = 0;
    const fam = fakeFamily({ onEnumerate: () => fam.add(ACCOUNT, CLIENT, `g-new-${++seq}`, 100) });
    const r = await service({ client, consent: fakeConsent(), familyRevoke: fam.familyRevoke, clock }).consume({ accountId: ACCOUNT, clientId: CLIENT, disconnectKey: KEY });
    assert.equal(r.status, "incomplete");
    assert.equal(fam.revokeCalls.length, 3);
  });

  test("마커 실패면 Family 폐기를 시도하지 않고 incomplete다", async () => {
    const client = memoryClient(); const clock = { t: 1000 }; const fam = fakeFamily();
    fam.add(ACCOUNT, CLIENT, "g-1", 100);
    const r = await service({ client, consent: fakeConsent({ markerOk: false }), familyRevoke: fam.familyRevoke, clock }).consume({ accountId: ACCOUNT, clientId: CLIENT, disconnectKey: KEY });
    assert.equal(r.status, "incomplete");
    assert.equal(fam.revokeCalls.length, 0);
  });

  test("키 매핑: 계정이 다르면 다른 disconnectId, 원문 disconnectKey는 저장되지 않는다", async () => {
    const client = memoryClient(); const clock = { t: 1000 }; const svc = service({ client, consent: fakeConsent(), familyRevoke: fakeFamily().familyRevoke, clock });
    const a = await svc.consume({ accountId: ACCOUNT, clientId: CLIENT, disconnectKey: KEY });
    const b = await svc.consume({ accountId: ACCOUNT2, clientId: CLIENT, disconnectKey: KEY });
    assert.notEqual(a.disconnectId, b.disconnectId);
    assert.equal(disconnectOpKey(ACCOUNT, CLIENT, KEY).includes(KEY), false);
    assert.equal(JSON.stringify([...client.items.values()]).includes(KEY), false);
  });

  test("재시도: 같은 키면 같은 disconnectId, completed 뒤에는 폐기를 다시 하지 않는다", async () => {
    const client = memoryClient(); const clock = { t: 1000 }; const fam = fakeFamily(); const svc = service({ client, consent: fakeConsent(), familyRevoke: fam.familyRevoke, clock });
    fam.add(ACCOUNT, CLIENT, "g-1", 100);
    const first = await svc.consume({ accountId: ACCOUNT, clientId: CLIENT, disconnectKey: KEY });
    clock.t = 2000;
    const again = await svc.consume({ accountId: ACCOUNT, clientId: CLIENT, disconnectKey: KEY });
    assert.equal(again.status, "completed");
    assert.equal(again.disconnectId, first.disconnectId);
    assert.equal(fam.revokeCalls.length, 1);
  });

  test("반례: A 해제 → 응답 유실(미완료) → 재동의로 B 생성 → 같은 키로 재전송 → B는 보존된다", async () => {
    const client = memoryClient(); const clock = { t: 1000 }; const consent = fakeConsent();
    const fam = fakeFamily({ failRevokeIds: new Set(["g-A"]) });
    fam.add(ACCOUNT, CLIENT, "g-A", 100);
    const svc = service({ client, consent, familyRevoke: fam.familyRevoke, clock });
    const first = await svc.consume({ accountId: ACCOUNT, clientId: CLIENT, disconnectKey: KEY });
    assert.equal(first.status, "incomplete"); // 응답 유실을 가정하고 호출자는 이 결과를 받지 못한 것으로 둔다
    // 재동의: 해제 시각(1000) 이후에 발급된 B grant
    fam.add(ACCOUNT, CLIENT, "g-B", 1500);
    fam.failRevokeIds.clear(); // 재시도에서는 폐기 장애가 풀렸다고 가정
    clock.t = 2000; // 재시도 시각은 다르지만 저장된 :d(1000)를 써야 한다
    const retry = await svc.consume({ accountId: ACCOUNT, clientId: CLIENT, disconnectKey: KEY });
    // MINOR-A: 범위 안 A는 폐기됐지만 B가 살아 있으므로 "완료"가 아니다(새로 해제를 안내한다). B는 여전히 폐기하지 않는다.
    assert.equal(retry.status, "incomplete");
    assert.equal(retry.newerConnection, true);
    assert.equal(retry.disconnectId, first.disconnectId);
    assert.ok(fam.revoked.has("g-A"));
    assert.equal(fam.revoked.has("g-B"), false, "B는 해제 시각 이후 발급이므로 보존");
    assert.equal(consent.calls.at(-1).disconnectedAt, 1000, "재시도는 저장된 :d를 쓴다");
  });

  test("저장소 읽기 실패는 StorageUnavailableError로 던진다(처음 보는 키 판별 불가 → 거부)", async () => {
    const client = memoryClient({ failGet: true });
    const svc = service({ client, consent: fakeConsent(), familyRevoke: fakeFamily().familyRevoke, clock: { t: 1000 } });
    await assert.rejects(() => svc.consume({ accountId: ACCOUNT, clientId: CLIENT, disconnectKey: KEY }), StorageUnavailableError);
  });
});

// ---- 허용 계정 거부의 로그 코드 (RPL-447) ----

describe("목록 밖 거부는 고정 코드 로그로 저장소 장애와 구분된다", () => {
  const CODE = "disconnect_account_not_allowed";
  const SESSION = "S".repeat(43);

  // 기본 로그(console.log)를 가로챈다. 운영에서 실제로 나가는 문자열을 본다.
  async function consumeOnce({ handoff, service, accountAllowed = () => false, breakGet = false, onLog = () => {} }) {
    const client = memoryClient();
    const start = createDisconnectStart({ clientId: CLIENT, client, commands: cmds, tableName: TABLE, now: () => NOW, newUid: () => UID, newSecret: () => SESSION, returnUrl: RETURN_URL });
    assert.equal((await start({ method: "GET", query: startQuery(), headers: {} })).statusCode, 303);
    const flow = breakGet ? { send: async () => { throw new StorageUnavailableError(new Error("down")); } } : client;
    const lines = [];
    const original = console.log;
    console.log = (...args) => { lines.push(args.map(String).join(" ")); onLog(); };
    try {
      const consume = createDisconnectConsume({
        client: flow, commands: cmds, tableName: TABLE, now: () => NOW, accountAllowed,
        handoff: { consume: handoff ?? (async () => ({ ok: true, accountId: ACCOUNT, clientId: CLIENT, disconnectKey: KEY })) },
        service: { consume: service ?? (async () => { throw new Error("부르면 안 된다"); }) },
      });
      const r = await consume({ method: "POST", body: JSON.stringify({ nonce: NONCE, interactionUid: UID }), headers: { cookie: cookieHeader(SESSION) } });
      return { r, lines };
    } finally {
      console.log = original;
    }
  }

  test("거부 때 정확히 한 줄, 코드만 남는다(계정·해시·nonce·키 없음)", async () => {
    const { r, lines } = await consumeOnce({});
    assert.equal(r.statusCode, 503);
    assert.equal(lines.length, 1);
    assert.deepEqual(JSON.parse(lines[0]), { event: CODE }, "코드 말고 다른 필드가 없다");
  });

  test("로그가 예외를 던져도 응답은 같은 503이다", async () => {
    const normal = await consumeOnce({});
    const broken = await consumeOnce({ onLog: () => { throw new Error("log down"); } });
    assert.equal(broken.lines.length, 1, "전제: 로그를 시도했다");
    assert.deepEqual(broken.r, normal.r);
  });

  test("저장소 장애 503과 허용 계정 처리에는 이 코드가 없다", async () => {
    const down = async () => { throw new StorageUnavailableError(new Error("down")); };
    const cases = [
      [{ breakGet: true }, 503],
      [{ handoff: down }, 503],
      [{ accountAllowed: () => true, service: down }, 503],
      [{ accountAllowed: () => true, service: async () => ({ status: "completed", disconnectId: "dx-log" }) }, 200],
    ];
    for (const [input, status] of cases) {
      const { r, lines } = await consumeOnce(input);
      assert.equal(r.statusCode, status);
      assert.equal(lines.some((l) => l.includes(CODE)), false);
    }
  });
});

// ---- /disconnect/start · /disconnect/consume 핸들러 단위 ----

function httpFlow({ handoffResult = null, serviceResult = { status: "completed", disconnectId: "dx-1" }, returnUrl = RETURN_URL } = {}) {
  const client = memoryClient();
  const handoffCalls = [];
  const serviceCalls = [];
  const handoff = {
    consume: async (args) => {
      handoffCalls.push(args);
      if (handoffResult instanceof Error) throw handoffResult;
      return handoffResult ?? { ok: true, accountId: ACCOUNT, clientId: CLIENT, disconnectKey: KEY };
    },
  };
  const svc = { consume: async (args) => { serviceCalls.push(args); return serviceResult; } };
  const start = createDisconnectStart({
    clientId: CLIENT, client, commands: cmds, tableName: TABLE, now: () => NOW, newUid: () => UID, newSecret: () => SECRET, returnUrl,
  });
  const consume = createDisconnectConsume({ client, commands: cmds, tableName: TABLE, handoff, service: svc, accountAllowed: (id) => id === ACCOUNT, now: () => NOW });
  return { client, start, consume, handoffCalls, serviceCalls };
}

const startQuery = (over = {}) => `?${new URLSearchParams({ clientId: CLIENT, disconnectKey: KEY, ...over }).toString()}`;
const cookieHeader = (secret = SECRET) => `${BIND_COOKIE_NAME}=${secret}`;

describe("/disconnect/start: 303로 FE 복귀, fragment에만 값, bindSecret은 쿠키로만", () => {
  test("GET이 아니면 405다", async () => {
    const f = httpFlow();
    const r = await f.start({ method: "POST", query: startQuery(), headers: {} });
    assert.equal(r.statusCode, 405);
  });

  test("복귀 주소가 설정되지 않으면 503이고 아무것도 저장하지 않는다(fail-closed)", async () => {
    const f = httpFlow({ returnUrl: null });
    const r = await f.start({ method: "GET", query: startQuery(), headers: {} });
    assert.equal(r.statusCode, 503);
    assert.equal(f.client.items.size, 0);
  });

  test("clientId가 다르거나 disconnectKey가 없으면 400이고 저장하지 않는다", async () => {
    const f = httpFlow();
    const bad1 = await f.start({ method: "GET", query: startQuery({ clientId: "other" }), headers: {} });
    const bad2 = await f.start({ method: "GET", query: `?clientId=${CLIENT}`, headers: {} });
    assert.equal(bad1.statusCode, 400);
    assert.equal(bad2.statusCode, 400);
    assert.equal(f.client.items.size, 0);
  });

  test("정상: 303 Location은 설정 복귀 주소 + fragment(interactionUid, bindingHash)뿐이다. query는 없다", async () => {
    const f = httpFlow();
    const r = await f.start({ method: "GET", query: startQuery(), headers: {} });
    assert.equal(r.statusCode, 303);
    assert.equal(r.body, "");
    const loc = r.headers.location;
    assert.equal(loc.startsWith(`${RETURN_URL}#`), true);
    const u = new URL(loc);
    assert.equal(u.search, "", "query 금지");
    const frag = new URLSearchParams(u.hash.replace(/^#/, ""));
    assert.deepEqual([...frag.keys()].sort(), ["bindingHash", "interactionUid"]);
    assert.equal(frag.get("interactionUid"), UID);
    assert.equal(frag.get("bindingHash"), bindingHash(SECRET, UID));
    assert.equal(loc.includes(SECRET), false, "bindSecret은 Location에 없다");
    assert.equal(r.headers["cache-control"], "no-store");
    assert.equal(r.headers["referrer-policy"], "no-referrer");
    assert.equal(r.cookies.length, 1);
    const c = r.cookies[0];
    assert.ok(c.startsWith(`${BIND_COOKIE_NAME}=${SECRET}`));
    for (const attr of ["HttpOnly", "Secure", "SameSite=Lax", "Path=/", "Max-Age=600"]) assert.ok(c.includes(attr), attr);
    assert.equal(/Domain=/i.test(c), false);
  });

  test("요청의 어떤 값도 복귀 주소로 쓰지 않는다(요청 쿼리에 다른 URL을 넣어도 설정 값을 쓴다)", async () => {
    const f = httpFlow();
    const r = await f.start({ method: "GET", query: startQuery({ returnUrl: "https://evil.example.test/x", redirect: "https://evil.example.test" }), headers: {} });
    assert.equal(r.statusCode, 303);
    assert.equal(r.headers.location.startsWith(`${RETURN_URL}#`), true);
  });

  test("저장 레코드: purpose=disconnect, clientId·disconnectKey 저장, bindSecret 원문은 저장하지 않는다", async () => {
    const f = httpFlow();
    await f.start({ method: "GET", query: startQuery(), headers: {} });
    const rec = f.client.items.get(`${DISCONNECT_INTERACTION_PREFIX}${UID}`);
    assert.equal(rec.purpose, "disconnect");
    assert.equal(rec.clientId, CLIENT);
    assert.equal(rec.disconnectKey, KEY);
    assert.equal(JSON.stringify(rec).includes(SECRET), false);
  });

  test("기존 유효 쿠키가 있으면 재사용하고 Set-Cookie를 새로 내지 않는다", async () => {
    const f = httpFlow();
    const r = await f.start({ method: "GET", query: startQuery(), headers: { cookie: cookieHeader() } });
    assert.equal(r.statusCode, 303);
    assert.deepEqual(r.cookies, []);
    assert.ok(r.headers.location.includes(`bindingHash=${bindingHash(SECRET, UID)}`));
  });
});

describe("/disconnect/consume: 쿠키·interaction 검증 뒤에만 핸드오프를 소비하고, 값은 서버 쪽만 쓴다", () => {
  async function started(f) {
    await f.start({ method: "GET", query: startQuery(), headers: {} });
    return UID;
  }

  test("POST가 아니면 405다", async () => {
    const f = httpFlow();
    const r = await f.consume({ method: "GET", body: "", headers: {} });
    assert.equal(r.statusCode, 405);
  });

  test("잘못된 본문은 400이고 원문을 응답에 넣지 않는다", async () => {
    const f = httpFlow();
    const r = await f.consume({ method: "POST", body: "{not json", headers: { cookie: cookieHeader() } });
    assert.equal(r.statusCode, 400);
    assert.equal(r.body.includes("not json"), false);
    assert.equal(f.handoffCalls.length, 0);
  });

  test("쿠키가 없으면 403이고 핸드오프를 소비하지 않는다", async () => {
    const f = httpFlow();
    const uid = await started(f);
    const r = await f.consume({ method: "POST", body: JSON.stringify({ nonce: NONCE, interactionUid: uid }), headers: {} });
    assert.equal(r.statusCode, 403);
    assert.equal(f.handoffCalls.length, 0);
  });

  test("다른 bindSecret 쿠키면 403이고 핸드오프를 소비하지 않는다", async () => {
    const f = httpFlow();
    const uid = await started(f);
    const other = crypto.randomBytes(32).toString("base64url");
    const r = await f.consume({ method: "POST", body: JSON.stringify({ nonce: NONCE, interactionUid: uid }), headers: { cookie: cookieHeader(other) } });
    assert.equal(r.statusCode, 403);
    assert.equal(f.handoffCalls.length, 0);
  });

  test("모르는 uid면 403이고 핸드오프를 소비하지 않는다", async () => {
    const f = httpFlow();
    await started(f);
    const r = await f.consume({ method: "POST", body: JSON.stringify({ nonce: NONCE, interactionUid: "x".repeat(43) }), headers: { cookie: cookieHeader() } });
    assert.equal(r.statusCode, 403);
    assert.equal(f.handoffCalls.length, 0);
  });

  test("본문의 clientId·accountId·disconnectKey는 무시하고, bindingHash는 쿠키로 다시 계산한다", async () => {
    const f = httpFlow();
    const uid = await started(f);
    const r = await f.consume({
      method: "POST",
      body: JSON.stringify({ nonce: NONCE, interactionUid: uid, clientId: "evil", accountId: "evil-acct", disconnectKey: "evil-key" }),
      headers: { cookie: cookieHeader() },
    });
    assert.equal(r.statusCode, 200);
    assert.equal(f.handoffCalls.length, 1);
    assert.equal(f.handoffCalls[0].clientId, CLIENT);
    assert.equal(f.handoffCalls[0].bindingHash, bindingHash(SECRET, uid));
    assert.deepEqual(f.serviceCalls[0], { accountId: ACCOUNT, clientId: CLIENT, disconnectKey: KEY });
  });

  test("핸드오프 값과 interaction 값이 다르면 403이고 서비스를 호출하지 않는다", async () => {
    const f = httpFlow({ handoffResult: { ok: true, accountId: ACCOUNT, clientId: CLIENT, disconnectKey: "other-key" } });
    const uid = await started(f);
    const r = await f.consume({ method: "POST", body: JSON.stringify({ nonce: NONCE, interactionUid: uid }), headers: { cookie: cookieHeader() } });
    assert.equal(r.statusCode, 403);
    assert.equal(f.serviceCalls.length, 0);
  });

  test("성공 응답은 status와 disconnectId만 낸다, 쿠키는 지운다", async () => {
    const f = httpFlow();
    const uid = await started(f);
    const r = await f.consume({ method: "POST", body: JSON.stringify({ nonce: NONCE, interactionUid: uid }), headers: { cookie: cookieHeader() } });
    assert.equal(r.statusCode, 200);
    assert.deepEqual(JSON.parse(r.body), { status: "completed", disconnectId: "dx-1" });
    assert.equal(r.body.includes(SECRET), false);
    assert.equal(r.cookies.length, 1);
    assert.ok(/Max-Age=0/.test(r.cookies[0]));
  });

  test("저장소 일시 오류는 503이다", async () => {
    const f = httpFlow({ handoffResult: new StorageUnavailableError(new Error("boom")) });
    const uid = await started(f);
    const r = await f.consume({ method: "POST", body: JSON.stringify({ nonce: NONCE, interactionUid: uid }), headers: { cookie: cookieHeader() } });
    assert.equal(r.statusCode, 503);
  });
});

let authSeq = 0;
function seedAuthTx(ddb, table, { consentRef, consentedAt, version }) {
  authSeq += 1;
  const transactionId = `tx-disc-${authSeq}-0000000001`;
  ddb.rawPut(table, { pk: authTxKey(transactionId), issuedAt: 1, expiresAt: 4_000_000_000, boundRef: consentRef, boundAt: consentedAt, boundVersion: version });
  return { consentRef, consentedAt, version, transactionId };
}

describe("Grant 발급 백링크: 동의 기록의 grantIds에 조건부 ADD, 실패하면 발급을 막는다", () => {
  const fakeCommands = {
    GetCommand: class { constructor(input) { this.input = input; } },
    PutCommand: class { constructor(input) { this.input = input; } },
    UpdateCommand: class { constructor(input) { this.input = input; } },
    DeleteCommand: class { constructor(input) { this.input = input; } },
    QueryCommand: class { constructor(input) { this.input = input; } },
    TransactWriteCommand: class { constructor(input) { this.input = input; } },
  };
  const recordingClient = (fail = null) => {
    const sent = [];
    return { sent, send: async (cmd) => { sent.push(cmd); if (fail) throw fail; return {}; } };
  };

  test("백링크는 동의 키에 grantId를 ADD(String Set)하고 기록이 없으면 조건으로 막는다", async () => {
    const client = recordingClient();
    const link = createGrantBacklink({ accountStatusTable: "test-account-status", syncState: () => "synced", client, commands: fakeCommands, tableName: "test-consent-table" });
    await link({ accountId: ACCOUNT, clientId: CLIENT, grantId: "test-only-grant-1", expected: { consentRef: "ref-t", consentedAt: 100, version: "ver-t", transactionId: "tx-t-0000000001" } });
    // 쓰기는 한 TransactWrite다(R7 MAJOR-02): AuthTx 확인(ConditionCheck) + 동의 기록 ADD(Update).
    const [cmd] = client.sent;
    assert.ok(cmd instanceof fakeCommands.TransactWriteCommand, "백링크는 TransactWrite 1회다");
    // 마지막 항목은 계정 상태 조건이다(부록 P.6): 정상 계정이고 동의가 차단 시각보다 뒤일 때만 쓴다.
    assert.equal(cmd.input.TransactItems.length, 3);
    const [check, upd, status] = cmd.input.TransactItems.map((t) => t.ConditionCheck ?? t.Update);
    assert.equal(status.TableName, "test-account-status");
    assert.deepEqual(status.Key, { accountId: ACCOUNT });
    assert.equal(status.ConditionExpression, "#as = :active AND #da = :granted AND (attribute_not_exists(#mr) OR #mr < :boundAt)");
    assert.equal(status.ExpressionAttributeValues[":boundAt"], 100);
    assert.equal(check.Key.pk, "AuthTx#tx-t-0000000001", "예약된 인가 트랜잭션을 확인한다");
    assert.equal(upd.UpdateExpression, "ADD #gs :g");
    assert.equal(upd.ConditionExpression, "attribute_exists(#pk) AND attribute_exists(#ca) AND #ca > :lower AND (attribute_not_exists(#dc) OR #dc < #ca) AND #cr = :boundRef AND #ca = :boundAt AND #vt = :boundVersion");
    assert.equal(upd.ExpressionAttributeValues[":boundRef"], "ref-t");
    assert.equal(upd.ExpressionAttributeValues[":boundAt"], 100);
    assert.equal(upd.ExpressionAttributeValues[":boundVersion"], "ver-t");
    assert.deepEqual([...upd.ExpressionAttributeValues[":g"]], ["test-only-grant-1"]);
    assert.equal(upd.Key.pk.includes(ACCOUNT), true);
  });

  test("기록이 없으면(조건 실패) 던진다", async () => {
    const e = new Error("cond"); e.name = "ConditionalCheckFailedException";
    const link = createGrantBacklink({ accountStatusTable: "test-account-status", syncState: () => "synced", client: recordingClient(e), commands: fakeCommands, tableName: "t" });
    await assert.rejects(link({ accountId: ACCOUNT, clientId: CLIENT, grantId: "g", expected: { consentRef: "r", consentedAt: 100, version: "v", transactionId: "tx-t-0000000002" } }), /연결할 수 없다/);
  });

  test("쓰기 장애는 StorageUnavailableError로 던진다", async () => {
    const link = createGrantBacklink({ accountStatusTable: "test-account-status", syncState: () => "synced", client: recordingClient(new Error("throttle")), commands: fakeCommands, tableName: "t" });
    await assert.rejects(link({ accountId: ACCOUNT, clientId: CLIENT, grantId: "g", expected: { consentRef: "r", consentedAt: 100, version: "v", transactionId: "tx-t-0000000003" } }), StorageUnavailableError);
  });

  test("백링크 쓰기가 실패하면 Grant 발급도 실패하고 Grant 쓰기는 일어나지 않는다(fail-closed)", async () => {
    // 기존 항목 읽기(Get)는 성공하고, 쓰기만 실패한다. 발급 쓰기는 백링크 트랜잭션 1회뿐이다(R8 MAJOR).
    const sent = [];
    const client = { send: async (cmd) => { sent.push(cmd); if (cmd instanceof fakeCommands.GetCommand) return {}; throw new Error("throttle"); } };
    const backlink = createGrantBacklink({ accountStatusTable: "test-account-status", syncState: () => "synced", client, commands: fakeCommands, tableName: "t" });
    const adapterFor = createDynamoAdapterFactory({ client, commands: fakeCommands, tableName: "live-token-table", grantBacklink: backlink });
    const scope = { consentRef: "ref-x", consentedAt: 100, version: "ver-x", transactionId: "tx-x-0000000001" };
    await assert.rejects(grantConsentScope.run(scope, () => adapterFor("Grant").upsert("test-only-grant-2", { accountId: ACCOUNT, clientId: CLIENT, grantId: "test-only-grant-2" }, 3600)));
    assert.equal(sent.filter((c) => c instanceof fakeCommands.TransactWriteCommand).length, 1, "쓰기 시도는 백링크 트랜잭션 1회뿐");
    assert.equal(sent.filter((c) => c.constructor.name === "PutCommand").length, 0, "Grant 단독 Put 없음");
  });

  test("Grant 쓰기는 백링크와 같은 트랜잭션 항목으로 전달되고, 별도 Put은 없다(R8 MAJOR)", async () => {
    const order = [];
    const seen = [];
    const backlink = async (args) => { seen.push(args); order.push("backlink:" + args.grantId); };
    const adapterFor = createDynamoAdapterFactory({ client: { send: async (cmd) => { order.push(cmd.constructor.name); return {}; } }, commands: fakeCommands, tableName: "live-token-table", grantBacklink: backlink });
    await adapterFor("Grant").upsert("test-only-grant-3", { accountId: ACCOUNT, clientId: CLIENT, grantId: "test-only-grant-3" }, 3600);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].extraItems.length, 1);
    assert.equal(seen[0].extraItems[0].Put.Item.pk, "Grant#test-only-grant-3");
    assert.equal(order.includes("PutCommand"), false, "Grant는 백링크 트랜잭션에서만 쓴다");
  });

  test("O472-M02 grantIdsOf: Set·배열은 목록, 기록 부재·grantIds 부재·형식 오류는 null(확정 불가, 빈 목록이 아니다)", () => {
    assert.deepEqual(grantIdsOf({ grantIds: new Set(["a", "b"]) }), ["a", "b"]);
    assert.deepEqual(grantIdsOf({ grantIds: ["c"] }), ["c"]);
    assert.deepEqual(grantIdsOf({ grantIds: new Set() }), [], "증명된 빈 목록");
    assert.equal(grantIdsOf({}), null);
    assert.equal(grantIdsOf(undefined), null);
    assert.equal(grantIdsOf({ grantIds: "a" }), null);
  });
});

describe("발급 백링크 원자 조건: 해제 경쟁·동시 발급·재동의 (실제 조건식 평가, 가짜 저장소)", () => {
  const T = "race-consent-table";
  const nowv = () => Math.floor(Date.now() / 1000);
  const ACC = "acct-race-1";
  const CLI = "client-race-1";
  const RES = "https://mcp.example.test/mcp";
  async function setupRace() {
    const ddb = createFakeDynamo({ schemas: { [T]: Object.freeze(["pk"]) } });
    const store = createConsentStore({ familyComplete: async () => true, client: ddb.client, commands: fakeDynamoCommands, tableName: T, now: nowv, syncState: () => "synced" });
    const at = nowv();
    const r = await store.record({ accountId: ACC, clientId: CLI, resource: RES, scope: "mcp:read", consentedAt: at, consentRef: "ref-race-1" });
    assert.equal(r.written, true);
    const raw = createGrantBacklink({ accountStatusTable: activeAccount(ddb, ACC), syncState: () => "synced", client: ddb.client, commands: fakeDynamoCommands, tableName: T, now: nowv });
    // 호출 시점의 동의 버전에 묶은 예약을 만든다. 해제 뒤 호출은 해제 마커 조건에서 거부돼야 한다(버전 불일치가 아니라).
    const expectedNow = () => seedAuthTx(ddb, T, { consentRef: "ref-race-1", consentedAt: at, version: ddb.rawGet(T, { pk: `Consent#${ACC}#${CLI}` }).consentVersion });
    const link = (args) => raw({ ...args, expected: args.expected ?? expectedNow() });
    return { ddb, store, link };
  }
  // grantIds가 없는 기록(발급 없음)은 증명된 빈 목록이다(백링크 추적 표식). 헬퍼는 빈 목록으로 읽는다.
  const grantsOf = async (ddb) => grantIdsOf(await ddb.client.send(new fakeDynamoCommands.GetCommand({ TableName: T, Key: { pk: `Consent#${ACC}#${CLI}` }, ConsistentRead: true })).then((o) => o.Item)) ?? [];

  test("동시 발급 두 건은 둘 다 목록에 남는다(ADD 집합 합집합, 유실 없음)", async () => {
    const { ddb, link } = await setupRace();
    await Promise.all([link({ accountId: ACC, clientId: CLI, grantId: "test-only-g-1" }), link({ accountId: ACC, clientId: CLI, grantId: "test-only-g-2" })]);
    assert.deepEqual((await grantsOf(ddb)).sort(), ["test-only-g-1", "test-only-g-2"]);
  });

  test("해제 전에 발급된 grant는 목록에 있어 폐기 대상이 된다", async () => {
    const { ddb, store, link } = await setupRace();
    await link({ accountId: ACC, clientId: CLI, grantId: "test-only-g-before" });
    await store.disconnect({ accountId: ACC, clientId: CLI, disconnectId: "dx-test", disconnectedAt: nowv() });
    assert.ok((await grantsOf(ddb)).includes("test-only-g-before"));
  });

  test("해제 마커가 동의보다 뒤면 발급이 거부되고 목록에 남지 않는다(해제 경쟁)", async () => {
    const { ddb, store, link } = await setupRace();
    await store.disconnect({ accountId: ACC, clientId: CLI, disconnectId: "dx-test", disconnectedAt: nowv() });
    await assert.rejects(link({ accountId: ACC, clientId: CLI, grantId: "test-only-g-late" }), /연결할 수 없다/);
    assert.equal((await grantsOf(ddb)).includes("test-only-g-late"), false);
  });

  test("재동의(해제 뒤 새 동의) 뒤에는 발급이 다시 허용된다", async () => {
    const { ddb, store, link } = await setupRace();
    await store.disconnect({ accountId: ACC, clientId: CLI, disconnectId: "dx-test", disconnectedAt: nowv() });
    const t2 = nowv() + 30;
    await store.record({ accountId: ACC, clientId: CLI, resource: RES, scope: "mcp:read", consentedAt: t2, consentRef: "ref-race-2" });
    const version2 = ddb.rawGet(T, { pk: `Consent#${ACC}#${CLI}` }).consentVersion;
    await link({ accountId: ACC, clientId: CLI, grantId: "test-only-g-new-family", expected: seedAuthTx(ddb, T, { consentRef: "ref-race-2", consentedAt: t2, version: version2 }) });
  });

  test("8시간을 넘긴 동의로는 발급이 거부된다", async () => {
    const ddb = createFakeDynamo({ schemas: { [T]: Object.freeze(["pk"]) } });
    const oldAt = nowv() - 8 * 3600 - 120;
    ddb.rawPut(T, { pk: `Consent#${ACC}#${CLI}`, accountId: ACC, clientId: CLI, resource: RES, scope: "mcp:read", consentRef: "ref-old", consentedAt: oldAt, consentVersion: "v-old" });
    const link = createGrantBacklink({ accountStatusTable: activeAccount(ddb, ACC), syncState: () => "synced", client: ddb.client, commands: fakeDynamoCommands, tableName: T, now: nowv });
    const expected = seedAuthTx(ddb, T, { consentRef: "ref-old", consentedAt: oldAt, version: "v-old" });
    await assert.rejects(link({ accountId: ACC, clientId: CLI, grantId: "test-only-g-stale", expected }), /연결할 수 없다/);
  });

  test("동의 기록이 없으면(연결할 기록 없음) 발급이 거부된다", async () => {
    const ddb = createFakeDynamo({ schemas: { [T]: Object.freeze(["pk"]) } });
    const link = createGrantBacklink({ accountStatusTable: activeAccount(ddb, ACC), syncState: () => "synced", client: ddb.client, commands: fakeDynamoCommands, tableName: T, now: nowv });
    const expected = seedAuthTx(ddb, T, { consentRef: "ref-none", consentedAt: nowv(), version: "v-none" });
    await assert.rejects(link({ accountId: ACC, clientId: CLI, grantId: "test-only-g-none", expected }), /연결할 수 없다/);
  });
});

describe("라운드 6 · 매핑 확정 뒤에만 마커를 쓰고, 부분 실패는 success로 보이지 않는다", () => {
  test("매핑 성공 → 마커 실패: incomplete이고 매핑 레코드에 같은 disconnectId가 남는다", async () => {
    const client = memoryClient(); const clock = { t: 1000 }; const fam = fakeFamily();
    fam.add(ACCOUNT, CLIENT, "g-1", 100);
    const r = await service({ client, consent: fakeConsent({ markerOk: false }), familyRevoke: fam.familyRevoke, clock }).consume({ accountId: ACCOUNT, clientId: CLIENT, disconnectKey: KEY });
    assert.equal(r.status, "incomplete");
    assert.equal(fam.revokeCalls.length, 0);
    const rec = [...client.items.values()].find((v) => v.disconnectId === r.disconnectId);
    assert.ok(rec, "매핑이 확정돼 있다");
    assert.equal(rec.status, "incomplete");
  });

  test("마커 성공 → 응답 유실(폐기 전 중단): 재시도는 같은 disconnectId·:d·disconnectId로 마커를 다시 쓰고 completed다", async () => {
    const client = memoryClient(); const clock = { t: 1000 }; const consent = fakeConsent();
    const fam = fakeFamily({ failRevokeIds: new Set(["g-1"]) });
    fam.add(ACCOUNT, CLIENT, "g-1", 100);
    const svc = service({ client, consent, familyRevoke: fam.familyRevoke, clock });
    const lost = await svc.consume({ accountId: ACCOUNT, clientId: CLIENT, disconnectKey: KEY }); // 호출자는 이 응답을 받지 못했다고 둔다
    assert.equal(lost.status, "incomplete");
    assert.equal(consent.calls.length, 1);
    fam.failRevokeIds.clear();
    clock.t = 2000;
    const retry = await svc.consume({ accountId: ACCOUNT, clientId: CLIENT, disconnectKey: KEY });
    assert.equal(retry.status, "completed");
    assert.equal(retry.disconnectId, lost.disconnectId);
    assert.equal(consent.calls.length, 2);
    assert.deepEqual(consent.calls[1], consent.calls[0], "마커 인자(:d, disconnectId)는 첫 시도와 같다");
  });

  test("매핑을 읽거나 확정하지 못하면 마커를 쓰지 않고 던진다(success 불가)", async () => {
    const client = memoryClient();
    client.send = async () => { throw new Error("network"); };
    const consent = fakeConsent();
    const svc = service({ client, consent, familyRevoke: fakeFamily().familyRevoke, clock: { t: 1000 } });
    await assert.rejects(() => svc.consume({ accountId: ACCOUNT, clientId: CLIENT, disconnectKey: KEY }), StorageUnavailableError);
    assert.equal(consent.calls.length, 0);
  });
});

describe("라운드 12 · 폐기 범위는 마커와 같은 :d(= 해제 시각 + 10초)다 (MAJOR-1 경계)", () => {
  test("consentedAt = :d는 폐기, :d + 1은 보존", async () => {
    const client = memoryClient();
    const clock = { t: 1000 }; // 해제 시각 t, 마커·범위 :d = t + 10 = 1010
    const consent = fakeConsent();
    const fam = fakeFamily();
    fam.add(ACCOUNT, CLIENT, "at-d", 1010);
    fam.add(ACCOUNT, CLIENT, "after-d", 1011);
    const r = await service({ client, consent, familyRevoke: fam.familyRevoke, clock }).consume({ accountId: ACCOUNT, clientId: CLIENT, disconnectKey: KEY });
    // MINOR-A: 범위 밖(:d + 1) grant가 살아 있으므로 "완료"가 아니다. 보존 자체(폐기하지 않음)는 그대로다.
    assert.equal(r.status, "incomplete");
    assert.equal(r.newerConnection, true);
    assert.deepEqual([...fam.revoked], ["at-d"]);
    assert.equal(consent.calls[0].disconnectedAt, 1000, "마커 인자는 해제 시각이고, 가산은 기록 쪽이 한다");
  });
});

describe("O472-02: RevokeRetry 재시도는 직접 폐기와 같은 범위 조건으로만 폐기한다", () => {
  const TOKEN = "scope-token-table";
  const ACC2 = "acct-scope-1";
  const CLI2 = "client-scope-1";
  const D2 = 1000; // 해제 시각(:d)
  // 해제 식별자는 실제 해제 경로(familyRevoke)가 넘기는 값과 같은 형식이다(O472-02 (a)).
  const scope = { accountId: ACC2, clientId: CLI2, disconnectedAt: D2, disconnectId: "dx-scope-1", disconnectKey: "DisconnectOp#dx-scope-1-op" };
  const grantRow = (id, consentedAt) => ({ pk: pkFor("Grant", id), model: "Grant", grantId: id, accountId: ACC2, clientId: CLI2, consentedAt });
  const seed = () => {
    const ddb = createFakeDynamo({ schemas: { [TOKEN]: Object.freeze(["pk"]) } });
    ddb.rawPut(TOKEN, grantRow("g-in", D2 - 100)); // 해제 전 동의: 범위 안
    ddb.rawPut(TOKEN, grantRow("g-out", D2 + 100)); // 해제 뒤 재동의: 범위 밖(보존)
    return ddb;
  };
  const adapterOver = (client) => createDynamoAdapterFactory({
    client, commands: fakeDynamoCommands, tableName: TOKEN, now: () => D2 + 500, retry: { attempts: 1, sleep: async () => {} },
  })("Grant");
  const drain = (ddb, grantIds) => drainRevokeRetries({
    client: ddb.client, commands: fakeDynamoCommands, tableName: TOKEN, grantIds, now: () => D2 + 10000, log: () => {},
    retry: { attempts: 1, sleep: async () => {} },
  });
  // 첫 폐기 쓰기 한 번(해당 grant)만 스로틀로 실패시키는 클라이언트
  const failRevokeOf = (ddb, grantId) => {
    const state = { failing: true };
    const client = {
      send: async (cmd) => {
        if (state.failing && cmd.constructor.name === "UpdateCommand" && cmd.input.Key.pk === pkFor("Grant", grantId)) {
          const e = new Error("throttle"); e.name = "ThrottlingException"; throw e;
        }
        return ddb.client.send(cmd);
      },
    };
    return { client, stop: () => { state.failing = false; } };
  };

  test("직접 폐기: 범위 밖 grant(해제 뒤 재동의)는 범위를 주면 폐기되지 않고 던진다", async () => {
    const ddb = seed();
    const adapter = adapterOver(ddb.client);
    await assert.rejects(adapter.revokeGrantRecord("g-out", scope), /범위 밖/);
    assert.notEqual(ddb.rawGet(TOKEN, { pk: pkFor("Grant", "g-out") }).revoked, true, "범위 밖 grant는 폐기 표식이 없다");
    await adapter.revokeGrantRecord("g-in", scope);
    assert.equal(ddb.rawGet(TOKEN, { pk: pkFor("Grant", "g-in") }).revoked, true, "범위 안 grant는 폐기된다");
  });

  test("재시도: 직접 폐기 쓰기가 실패한 범위 밖 grant는 복구 드레인에서도 폐기되지 않는다", async () => {
    const ddb = seed();
    const flaky = failRevokeOf(ddb, "g-out");
    await assert.rejects(adapterOver(flaky.client).revokeGrantRecord("g-out", scope)); // 1차 폐기 실패 → 표식
    flaky.stop();
    await drain(ddb, ["g-out"]);
    assert.notEqual(ddb.rawGet(TOKEN, { pk: pkFor("Grant", "g-out") }).revoked, true, "재시도가 범위 밖 grant를 폐기하면 안 된다");
    assert.equal(ddb.rawGet(TOKEN, { pk: revokeRetryPk("g-out") }), undefined, "범위 밖 표식은 정리된다");
  });

  test("재시도: 범위 안 grant는 같은 표식으로 복구 드레인에서 폐기된다", async () => {
    const ddb = seed();
    const flaky = failRevokeOf(ddb, "g-in");
    await assert.rejects(adapterOver(flaky.client).revokeGrantRecord("g-in", scope));
    flaky.stop();
    await drain(ddb, ["g-in"]);
    assert.equal(ddb.rawGet(TOKEN, { pk: pkFor("Grant", "g-in") }).revoked, true);
  });
});

// D4: 해제 시작의 303은 요청마다 한 번이고, 같은 소비를 다시 보내도 서비스(폐기)를 또 부르지 않는다. 해제 멱등성 계약은 그대로다.
describe("D4 · 해제 시작 303은 한 번이고, 같은 소비를 다시 보내도 서비스는 한 번만 호출된다", () => {
  test("시작 1회 → 303 1회, 소비 1회 → 200, 같은 소비 재전송 → 403이고 서비스 호출은 1회뿐이다", async () => {
    const f = httpFlow();
    const start = await f.start({ method: "GET", query: startQuery(), headers: {} });
    assert.equal(start.statusCode, 303, "시작은 FE 복귀 303을 한 번 준다");
    const used = new Set();
    const serviceCalls = [];
    // 핸드오프는 nonce당 1회만 소비된다(실제 consumer의 계약을 흉내 낸다).
    const handoff = {
      consume: async ({ nonce }) => {
        if (used.has(nonce)) return { ok: false };
        used.add(nonce);
        return { ok: true, accountId: ACCOUNT, clientId: CLIENT, disconnectKey: KEY };
      },
    };
    const svc = { consume: async (a) => { serviceCalls.push(a); return { status: "completed", disconnectId: "dx-d4" }; } };
    const consume = createDisconnectConsume({ client: f.client, commands: cmds, tableName: TABLE, handoff, service: svc, accountAllowed: (id) => id === ACCOUNT, now: () => NOW });
    const body = JSON.stringify({ nonce: NONCE, interactionUid: UID });
    const first = await consume({ method: "POST", body, headers: { cookie: cookieHeader() } });
    assert.equal(first.statusCode, 200);
    const again = await consume({ method: "POST", body, headers: { cookie: cookieHeader() } });
    assert.equal(again.statusCode, 403, "같은 소비 재전송은 거부된다");
    assert.equal(serviceCalls.length, 1, "폐기 서비스는 한 번만 호출된다");
  });
});
