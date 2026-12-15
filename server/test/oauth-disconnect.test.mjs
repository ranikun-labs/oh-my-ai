// 연결 해제 소비 테스트 (RPL-448 2단계). 메모리 가짜 저장소만 쓴다. AWS와 Identity를 호출하지 않는다.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { createDisconnectService, createFamilyRevoke } from "../oauth/disconnect.mjs";
import { createDynamoAdapterFactory, StorageUnavailableError, sha256Hex } from "../oauth/dynamo-adapter.mjs";
import { createConsentStore, createGrantBacklink, grantIdsOf } from "../oauth/consent-store.mjs";
import { commands as fakeDynamoCommands, createFakeDynamo } from "./oauth/fake-dynamo.mjs";
import { DISCONNECT_CONSUME_PATH, createOAuthLambdaHandler } from "../oauth/lambda-entry.mjs";

class PutCommand { constructor(input) { this.input = input; } }
class GetCommand { constructor(input) { this.input = input; } }
class UpdateCommand { constructor(input) { this.input = input; } }
const cmds = { PutCommand, GetCommand, UpdateCommand };
const ACCOUNT = "test-only-account-1";
const CLIENT = "test-only-client";
const KEY = "test-only-disconnect-key";

function memoryClient({ failUpdate = false } = {}) {
  const items = new Map();
  const client = {
    items,
    async send(cmd) {
      const { TableName, Key, Item } = cmd.input;
      if (cmd instanceof GetCommand) return { Item: items.get(Key?.pk) ?? items.get(Item?.pk) };
      if (cmd instanceof PutCommand) {
        if (items.has(Item.pk)) { const e = new Error("exists"); e.name = "ConditionalCheckFailedException"; throw e; }
        items.set(Item.pk, { ...Item });
        return {};
      }
      if (cmd instanceof UpdateCommand) {
        if (failUpdate) throw new Error("boom");
        const cur = items.get(Key.pk);
        if (!cur || cur.status !== cmd.input.ExpressionAttributeValues[":incomplete"]) {
          const e = new Error("cond"); e.name = "ConditionalCheckFailedException"; throw e;
        }
        cur.status = cmd.input.ExpressionAttributeValues[":completed"];
        return {};
      }
      throw new Error("unexpected command");
    },
  };
  return client;
}

const handoffOk = (overrides = {}) => ({
  consume: async () => ({ ok: true, accountId: ACCOUNT, clientId: CLIENT, disconnectKey: KEY, ...overrides }),
});
const consentOk = () => ({ disconnect: async () => ({ markerOk: true, markerWritten: true }) });
const input = { nonce: "test-only-nonce", bindingHash: "test-only-binding", clientId: CLIENT };

function build({ handoff = handoffOk(), consent = consentOk(), familyRevoke, client = memoryClient() } = {}) {
  return createDisconnectService({
    handoff, consent, familyRevoke,
    store: { client, commands: cmds, tableName: "test-token-table" },
    now: () => 1000,
    newId: () => "test-only-disconnect-id",
  });
}

describe("연결 해제 소비: completed는 Family 폐기 성공 뒤에만", () => {
  test("정상: 해제 표식과 Family 폐기가 모두 성공하면 completed", async () => {
    let calls = 0;
    const svc = build({ familyRevoke: async () => { calls += 1; return { ok: true }; } });
    const r = await svc.consume(input);
    assert.deepEqual(r, { ok: true, status: "completed", disconnectId: "test-only-disconnect-id" });
    assert.equal(calls, 1);
  });

  test("(a) Family 폐기 실패 → incomplete (completed를 돌려주지 않는다)", async () => {
    const svc = build({ familyRevoke: async () => ({ ok: false }) });
    const r = await svc.consume(input);
    assert.equal(r.status, "incomplete");
    assert.equal(r.disconnectId, "test-only-disconnect-id");
  });

  test("(a2) Family 폐기가 예외를 던져도 incomplete", async () => {
    const svc = build({ familyRevoke: async () => { throw new Error("partial"); } });
    assert.equal((await svc.consume(input)).status, "incomplete");
  });

  test("Family 폐기 주입이 없으면 항상 incomplete", async () => {
    const svc = build({});
    assert.equal((await svc.consume(input)).status, "incomplete");
  });

  test("해제 표식 실패 → Family 폐기를 호출하지 않고 incomplete", async () => {
    let calls = 0;
    const svc = build({
      consent: { disconnect: async () => ({ markerOk: false, markerWritten: false, reason: "client_unverified" }) },
      familyRevoke: async () => { calls += 1; return { ok: true }; },
    });
    assert.equal((await svc.consume(input)).status, "incomplete");
    assert.equal(calls, 0);
  });

  test("(b) 재시도: 같은 disconnectKey면 같은 disconnectId, 완료 뒤에는 폐기를 다시 하지 않는다", async () => {
    const client = memoryClient();
    let calls = 0;
    const failing = build({ client, familyRevoke: async () => ({ ok: false }) });
    const first = await failing.consume(input);
    assert.equal(first.status, "incomplete");
    const ok = build({ client, familyRevoke: async () => { calls += 1; return { ok: true }; }, newId: () => "other-id" });
    const second = await ok.consume(input);
    assert.deepEqual(second, { ok: true, status: "completed", disconnectId: "test-only-disconnect-id" });
    const third = await ok.consume(input);
    assert.deepEqual(third, { ok: true, status: "completed", disconnectId: "test-only-disconnect-id" });
    assert.equal(calls, 1);
  });

  test("(c) completed 표시 쓰기가 실패하면 completed를 돌려주지 않고 던진다", async () => {
    const svc = build({ client: memoryClient({ failUpdate: true }), familyRevoke: async () => ({ ok: true }) });
    await assert.rejects(svc.consume(input), StorageUnavailableError);
  });

  test("같은 disconnectKey가 다른 계정에 묶이면 거부한다", async () => {
    const client = memoryClient();
    await build({ client, familyRevoke: async () => ({ ok: false }) }).consume(input);
    const other = build({ client, handoff: handoffOk({ accountId: "test-only-account-2" }), familyRevoke: async () => ({ ok: true }) });
    assert.deepEqual(await other.consume(input), { ok: false, status: 403, error: "disconnect_denied" });
  });

  test("핸드오프 거부 → 403 disconnect_denied, 저장 기록을 만들지 않는다", async () => {
    const client = memoryClient();
    const svc = build({ client, handoff: { consume: async () => ({ ok: false, status: 403, error: "login_denied" }) }, familyRevoke: async () => ({ ok: true }) });
    assert.deepEqual(await svc.consume(input), { ok: false, status: 403, error: "disconnect_denied" });
    assert.equal(client.items.size, 0);
  });

  test("기록 키는 disconnectKey의 해시다(원문 미저장)", async () => {
    const client = memoryClient();
    await build({ client, familyRevoke: async () => ({ ok: false }) }).consume(input);
    const keys = [...client.items.keys()];
    assert.deepEqual(keys, [`DisconnectOp#${sha256Hex(KEY)}`]);
    assert.ok(!keys[0].includes(KEY));
  });

  test("의존성 누락은 생성 시점에 던진다", () => {
    assert.throws(() => createDisconnectService({ handoff: null, consent: consentOk(), store: { client: memoryClient(), commands: cmds, tableName: "t" } }));
    assert.throws(() => createDisconnectService({ handoff: handoffOk(), consent: consentOk(), store: { client: memoryClient(), commands: cmds, tableName: "" } }));
  });
});

describe("/disconnect/consume HTTP 경로", () => {
  const ORIGIN_SERVICE = { callback: async () => {} };
  const make = (disconnectConsume) => createOAuthLambdaHandler({ service: ORIGIN_SERVICE, issuer: "https://issuer.example.test", resourceId: "https://mcp.example.test/mcp", disconnectConsume });
  const event = (body, extra = {}) => ({
    rawPath: DISCONNECT_CONSUME_PATH,
    requestContext: { http: { method: "POST", sourceIp: "192.0.2.1" } },
    headers: {},
    body: typeof body === "string" ? body : JSON.stringify(body),
    ...extra,
  });

  test("연결 전에는 503으로 닫힌다", async () => {
    const r = await make(undefined)(event(input));
    assert.equal(r.statusCode, 503);
  });

  test("GET은 405", async () => {
    const r = await make(async () => ({ ok: true }))(event(input, { requestContext: { http: { method: "GET" } } }));
    assert.equal(r.statusCode, 405);
  });

  test("잘못된 본문은 400이고 원문을 넣지 않는다", async () => {
    const r = await make(async () => ({ ok: true }))(event("{not-json test-only-secret"));
    assert.equal(r.statusCode, 400);
    assert.ok(!r.body.includes("test-only-secret"));
  });

  test("Origin이 있으면 403이고 소비 함수를 호출하지 않는다", async () => {
    let called = false;
    const r = await make(async () => { called = true; return { ok: true }; })(event(input, { headers: { origin: "https://evil.example.test" } }));
    assert.equal(r.statusCode, 403);
    assert.equal(called, false);
  });

  test("성공 응답은 status와 disconnectId만 낸다", async () => {
    const r = await make(async () => ({ ok: true, status: "incomplete", disconnectId: "test-only-disconnect-id", accountId: ACCOUNT }))(event(input));
    assert.equal(r.statusCode, 200);
    assert.deepEqual(JSON.parse(r.body), { status: "incomplete", disconnectId: "test-only-disconnect-id" });
  });

  test("저장소 일시 오류는 503 StorageUnavailable", async () => {
    const r = await make(async () => { throw new StorageUnavailableError(new Error("x")); })(event(input));
    assert.equal(r.statusCode, 503);
    assert.equal(JSON.parse(r.body).error, "StorageUnavailable");
  });

  test("/disconnect/start는 Lambda에서 영구히 닫혀 있다(503, 핸드오프 생성은 Core 담당)", async () => {
    const r = await make(async () => ({ ok: true }))({ rawPath: "/disconnect/start", requestContext: { http: { method: "POST" } }, headers: {}, body: "" });
    assert.equal(r.statusCode, 503);
  });
});

describe("Family 폐기 어댑터: 계정·클라이언트의 grant를 전부 폐기하고 하나씩 재확인한다", () => {
  const mk = (over = {}) => {
    const log = { revoked: [], confirmed: [] };
    const deps = {
      resolveGrantIds: async () => ["test-only-grant-1"],
      revokeGrant: async (id) => { log.revoked.push(id); },
      confirmRevoked: async (id) => { log.confirmed.push(id); return true; },
      ...over,
    };
    return { familyRevoke: createFamilyRevoke(deps), log };
  };
  const args = { accountId: ACCOUNT, clientId: CLIENT };

  test("grantId 1개: 폐기 후 재확인이 true면 ok", async () => {
    const { familyRevoke, log } = mk();
    assert.deepEqual(await familyRevoke(args), { ok: true });
    assert.deepEqual(log.revoked, ["test-only-grant-1"]);
    assert.deepEqual(log.confirmed, ["test-only-grant-1"]);
  });

  test("부분 폐기: 폐기는 됐지만 재확인이 false면 실패다(completed로 가지 않는다)", async () => {
    const { familyRevoke } = mk({ confirmRevoked: async () => false });
    assert.deepEqual(await familyRevoke(args), { ok: false, reason: "partial_unconfirmed" });
  });

  test("폐기 중 오류면 실패이고 재확인하지 않는다", async () => {
    const { familyRevoke, log } = mk({ revokeGrant: async () => { throw new Error("throttle"); } });
    assert.equal((await familyRevoke(args)).ok, false);
    assert.deepEqual(log.confirmed, []);
  });

  test("(0개) grantId가 없으면 아무것도 폐기하지 않고 실패한다", async () => {
    const { familyRevoke, log } = mk({ resolveGrantIds: async () => [] });
    assert.deepEqual(await familyRevoke(args), { ok: false, reason: "grant_none" });
    assert.deepEqual(log.revoked, []);
  });

  test("(여러 개) 전부 폐기하고 각각 재확인한다", async () => {
    const { familyRevoke, log } = mk({ resolveGrantIds: async () => ["g-1", "g-2", "g-1"] });
    assert.deepEqual(await familyRevoke(args), { ok: true });
    assert.deepEqual(log.revoked, ["g-1", "g-2"]);
    assert.deepEqual(log.confirmed, ["g-1", "g-2"]);
  });

  test("(여러 개, 부분 실패) 하나라도 재확인이 실패하면 실패이고 남은 grant는 건드리지 않는다", async () => {
    const { familyRevoke, log } = mk({
      resolveGrantIds: async () => ["g-1", "g-2", "g-3"],
      confirmRevoked: async (id) => id !== "g-2",
    });
    assert.deepEqual(await familyRevoke(args), { ok: false, reason: "partial_unconfirmed" });
    assert.deepEqual(log.revoked, ["g-1", "g-2"]);
  });

  test("grantIds가 없는 기존 동의 기록이면 해제는 incomplete다", async () => {
    const { familyRevoke, log } = mk({ resolveGrantIds: async () => grantIdsOf(undefined) });
    const svc = build({ client: memoryClient(), familyRevoke });
    assert.equal((await svc.consume(input)).status, "incomplete");
    assert.deepEqual(log.revoked, []);
  });

  test("grantId 조회 실패도 실패다", async () => {
    const { familyRevoke, log } = mk({ resolveGrantIds: async () => { throw new Error("read"); } });
    assert.equal((await familyRevoke(args)).ok, false);
    assert.deepEqual(log.revoked, []);
  });

  test("Family 폐기 실패가 연결 해제에서 incomplete로 이어진다", async () => {
    const { familyRevoke } = mk({ resolveGrantIds: async () => [] });
    const client = memoryClient();
    const svc = build({ client, familyRevoke });
    assert.equal((await svc.consume(input)).status, "incomplete");
  });

  test("주입이 불완전하면 생성에서 던진다", () => {
    assert.throws(() => createFamilyRevoke({ resolveGrantIds: async () => [] }));
  });
});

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
    const link = createGrantBacklink({ client, commands: fakeCommands, tableName: "test-consent-table" });
    await link({ accountId: ACCOUNT, clientId: CLIENT, grantId: "test-only-grant-1" });
    const [cmd] = client.sent;
    assert.equal(cmd.input.UpdateExpression, "ADD #gs :g");
    assert.equal(cmd.input.ConditionExpression, "attribute_exists(#pk) AND attribute_exists(#ca) AND #ca > :lower AND (attribute_not_exists(#dc) OR #dc < #ca)");
    assert.deepEqual([...cmd.input.ExpressionAttributeValues[":g"]], ["test-only-grant-1"]);
    assert.equal(cmd.input.Key.pk.includes(ACCOUNT), true);
  });

  test("기록이 없으면(조건 실패) 던진다", async () => {
    const e = new Error("cond"); e.name = "ConditionalCheckFailedException";
    const link = createGrantBacklink({ client: recordingClient(e), commands: fakeCommands, tableName: "t" });
    await assert.rejects(link({ accountId: ACCOUNT, clientId: CLIENT, grantId: "g" }), /연결할 수 없다/);
  });

  test("쓰기 장애는 StorageUnavailableError로 던진다", async () => {
    const link = createGrantBacklink({ client: recordingClient(new Error("throttle")), commands: fakeCommands, tableName: "t" });
    await assert.rejects(link({ accountId: ACCOUNT, clientId: CLIENT, grantId: "g" }), StorageUnavailableError);
  });

  test("백링크 쓰기가 실패하면 Grant 발급도 실패하고 Grant 쓰기는 일어나지 않는다(fail-closed)", async () => {
    const client = recordingClient(new Error("throttle"));
    const backlink = createGrantBacklink({ client, commands: fakeCommands, tableName: "t" });
    const adapterFor = createDynamoAdapterFactory({ client, commands: fakeCommands, tableName: "live-token-table", grantBacklink: backlink });
    await assert.rejects(adapterFor("Grant").upsert("test-only-grant-2", { accountId: ACCOUNT, clientId: CLIENT, grantId: "test-only-grant-2" }, 3600));
    assert.equal(client.sent.length, 1); // 백링크 시도 1회뿐, Grant Put 없음
    assert.equal(client.sent[0].constructor.name, "UpdateCommand");
  });

  test("백링크가 성공하면 Grant 쓰기 전에 백링크가 먼저 일어난다", async () => {
    const client = recordingClient();
    const order = [];
    const backlink = async (args) => { order.push(`backlink:${args.grantId}`); };
    const adapterFor = createDynamoAdapterFactory({ client: { send: async (cmd) => { order.push(cmd.constructor.name); return {}; } }, commands: fakeCommands, tableName: "live-token-table", grantBacklink: backlink });
    await adapterFor("Grant").upsert("test-only-grant-3", { accountId: ACCOUNT, clientId: CLIENT, grantId: "test-only-grant-3" }, 3600);
    assert.equal(order[0], "backlink:test-only-grant-3");
    assert.ok(order.indexOf("backlink:test-only-grant-3") < order.findIndex((x) => x !== order[0]));
  });

  test("grantIdsOf: Set·배열은 목록, 없거나 다른 형식은 빈 목록이다", () => {
    assert.deepEqual(grantIdsOf({ grantIds: new Set(["a", "b"]) }), ["a", "b"]);
    assert.deepEqual(grantIdsOf({ grantIds: ["c"] }), ["c"]);
    assert.deepEqual(grantIdsOf({}), []);
    assert.deepEqual(grantIdsOf(undefined), []);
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
    const store = createConsentStore({ client: ddb.client, commands: fakeDynamoCommands, tableName: T, now: nowv, syncState: () => "synced" });
    const r = await store.record({ accountId: ACC, clientId: CLI, resource: RES, scope: "mcp:read", consentedAt: nowv(), consentRef: "ref-race-1" });
    assert.equal(r.written, true);
    const link = createGrantBacklink({ client: ddb.client, commands: fakeDynamoCommands, tableName: T, now: nowv });
    return { ddb, store, link };
  }
  const grantsOf = async (ddb) => grantIdsOf(await ddb.client.send(new fakeDynamoCommands.GetCommand({ TableName: T, Key: { pk: `Consent#${ACC}#${CLI}` }, ConsistentRead: true })).then((o) => o.Item));

  test("동시 발급 두 건은 둘 다 목록에 남는다(ADD 집합 합집합, 유실 없음)", async () => {
    const { ddb, link } = await setupRace();
    await Promise.all([link({ accountId: ACC, clientId: CLI, grantId: "test-only-g-1" }), link({ accountId: ACC, clientId: CLI, grantId: "test-only-g-2" })]);
    assert.deepEqual((await grantsOf(ddb)).sort(), ["test-only-g-1", "test-only-g-2"]);
  });

  test("해제 전에 발급된 grant는 목록에 있어 폐기 대상이 된다", async () => {
    const { ddb, store, link } = await setupRace();
    await link({ accountId: ACC, clientId: CLI, grantId: "test-only-g-before" });
    await store.disconnect({ accountId: ACC, clientId: CLI, disconnectedAt: nowv() });
    assert.ok((await grantsOf(ddb)).includes("test-only-g-before"));
  });

  test("해제 마커가 동의보다 뒤면 발급이 거부되고 목록에 남지 않는다(해제 경쟁)", async () => {
    const { ddb, store, link } = await setupRace();
    await store.disconnect({ accountId: ACC, clientId: CLI, disconnectedAt: nowv() });
    await assert.rejects(link({ accountId: ACC, clientId: CLI, grantId: "test-only-g-late" }), /연결할 수 없다/);
    assert.equal((await grantsOf(ddb)).includes("test-only-g-late"), false);
  });

  test("재동의(해제 뒤 새 동의) 뒤에는 발급이 다시 허용된다", async () => {
    const { store, link } = await setupRace();
    await store.disconnect({ accountId: ACC, clientId: CLI, disconnectedAt: nowv() });
    await store.record({ accountId: ACC, clientId: CLI, resource: RES, scope: "mcp:read", consentedAt: nowv() + 30, consentRef: "ref-race-2" });
    await link({ accountId: ACC, clientId: CLI, grantId: "test-only-g-new-family" });
  });

  test("8시간을 넘긴 동의로는 발급이 거부된다", async () => {
    const ddb = createFakeDynamo({ schemas: { [T]: Object.freeze(["pk"]) } });
    ddb.rawPut(T, { pk: `Consent#${ACC}#${CLI}`, accountId: ACC, clientId: CLI, resource: RES, scope: "mcp:read", consentRef: "ref-old", consentedAt: nowv() - 8 * 3600 - 120 });
    const link = createGrantBacklink({ client: ddb.client, commands: fakeDynamoCommands, tableName: T, now: nowv });
    await assert.rejects(link({ accountId: ACC, clientId: CLI, grantId: "test-only-g-stale" }), /연결할 수 없다/);
  });

  test("동의 기록이 없으면(연결할 기록 없음) 발급이 거부된다", async () => {
    const ddb = createFakeDynamo({ schemas: { [T]: Object.freeze(["pk"]) } });
    const link = createGrantBacklink({ client: ddb.client, commands: fakeDynamoCommands, tableName: T, now: nowv });
    await assert.rejects(link({ accountId: ACC, clientId: CLI, grantId: "test-only-g-none" }), /연결할 수 없다/);
  });
});
