// 연결 해제 소비 테스트 (RPL-448 2단계). 메모리 가짜 저장소만 쓴다. AWS와 Identity를 호출하지 않는다.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { createDisconnectService, createFamilyRevoke } from "../oauth/disconnect.mjs";
import { StorageUnavailableError, sha256Hex } from "../oauth/dynamo-adapter.mjs";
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

describe("Family 폐기 어댑터: grantId가 정확히 1개일 때만 폐기하고, 재확인으로 확정한다", () => {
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

  test("grantId 없음: 아무것도 폐기하지 않고 실패한다", async () => {
    const { familyRevoke, log } = mk({ resolveGrantIds: async () => [] });
    assert.deepEqual(await familyRevoke(args), { ok: false, reason: "grant_not_unique" });
    assert.deepEqual(log.revoked, []);
  });

  test("grantId가 여러 개면 확정할 수 없으므로 아무것도 폐기하지 않는다", async () => {
    const { familyRevoke, log } = mk({ resolveGrantIds: async () => ["g-1", "g-2"] });
    assert.deepEqual(await familyRevoke(args), { ok: false, reason: "grant_not_unique" });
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
