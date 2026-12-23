// 연결 해제 뒤 재연결 문제 (RPL-619). 해제 표시가 "동의 기록 부재 확인"을 담을 때만 유효한 Grant가 없는 것으로 본다(계약 §10.2.a S6).
// 기본은 가짜 저장소로 돈다. OAUTH_TEST_DYNAMODB_LOCAL=http://127.0.0.1:<port>를 주면 같은 시험을 DynamoDB Local에서 돌린다.
// 로컬 주소가 아니면 거부한다(실제 AWS에 쓰지 않는다).
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { describe, test } from "node:test";
import { createBacklinkEnumerator, createLostConsentGrantLister, createBacklinkProof } from "../oauth/backlink-proof.mjs";
import {
  authTxKey, clientEpochKey, consentKey, continuationTxId, createConsentStore, createFamilyCompletion, createGrantBacklink,
} from "../oauth/consent-store.mjs";
import { createDynamoAdapterFactory, drainRevokeRetries, grantConsentScope, grantHistoryKey, revokeScopeOf, revokeUpdateInput } from "../oauth/dynamo-adapter.mjs";
import { createDisconnectStart, DISCONNECT_INTERACTION_PREFIX } from "../oauth/disconnect-flow.mjs";
import { createDisconnectService, createFamilyRevoke } from "../oauth/disconnect.mjs";
import { createHandoffStep2, Step2RejectedError } from "../oauth/handoff-step2.mjs";
import { commands as fakeCommands, createFakeDynamo } from "./oauth/fake-dynamo.mjs";

const LOCAL = process.env.OAUTH_TEST_DYNAMODB_LOCAL;
const ACC = "acct-619";
const CLI = "client-619";
const RES = "https://mcp.example.test/mcp";
const SCOPE = "mcp:read";
const T0 = 1_800_000_000;
const DAY = 86_400;
const PROOF = "consentAbsentAtDisconnect";
const SYNCED = () => "synced";

// 저장소 항목 크기 한도(400KB). 공용 가짜 저장소에는 없으므로 여기서 실제 저장소와 같은 모양으로 거부한다. 크기는 이름·값의 바이트 합으로 어림한다.
// 실제 한도는 같은 시험을 DynamoDB Local에서 돌려 확인한다.
const ITEM_LIMIT = 400 * 1024;
const sizeOf = (v) => {
  if (typeof v === "string") return Buffer.byteLength(v);
  if (v instanceof Set || Array.isArray(v)) return [...v].reduce((n, x) => n + sizeOf(x) + 1, 3);
  if (v !== null && typeof v === "object") return Object.entries(v).reduce((n, [k, x]) => n + Buffer.byteLength(k) + sizeOf(x) + 1, 3);
  return typeof v === "number" ? 8 : 1;
};
function rejectOversized(input) {
  // Update는 이 쓰기가 남기는 속성(키와 SET 대상)으로 센다. 조건에만 쓰는 값은 항목에 남지 않는다.
  const written = (op) => op?.Item ?? { ...op?.Key, ...Object.fromEntries([...(op?.UpdateExpression ?? "").matchAll(/(#\w+) = (:\w+)/g)].map(([, n, v]) => [op.ExpressionAttributeNames[n], op.ExpressionAttributeValues[v]])) };
  const tooBig = (op) => sizeOf(written(op)) > ITEM_LIMIT;
  if (Array.isArray(input.TransactItems)) {
    const reasons = input.TransactItems.map((i) => (tooBig(i.Put ?? i.Update) ? { Code: "ValidationError", Message: "Item size to update has exceeded the maximum allowed size" } : { Code: "None" }));
    if (reasons.some((x) => x.Code !== "None")) throw Object.assign(new Error("Transaction cancelled"), { name: "TransactionCanceledException", CancellationReasons: reasons });
  } else if (tooBig(input)) {
    throw Object.assign(new Error("Item size has exceeded the maximum allowed size"), { name: "ValidationException" });
  }
}

async function backend() {
  const consents = `t619-consent-${crypto.randomUUID()}`;
  const tokens = `t619-token-${crypto.randomUUID()}`;
  const accounts = `t619-account-${crypto.randomUUID()}`;
  if (!LOCAL) {
    const ddb = createFakeDynamo({ schemas: { [consents]: Object.freeze(["pk"]), [tokens]: Object.freeze(["pk"]), [accounts]: Object.freeze(["accountId"]) } });
    // 공용 가짜 저장소에는 Scan이 없다. 백링크 점검이 쓰는 모양(model = Grant)만 여기서 답한다.
    class ScanCommand { constructor(input) { this.input = input; } }
    const send = async (cmd) => {
      if (cmd instanceof ScanCommand) return { Items: ddb.dump().filter((r) => r.table === cmd.input.TableName && r.item.model === "Grant").map((r) => r.item) };
      rejectOversized(cmd.input);
      return ddb.client.send(cmd);
    };
    return { consents, tokens, accounts, commands: { ...fakeCommands, ScanCommand }, client: { ...ddb.client, send } };
  }
  if (!["127.0.0.1", "localhost"].includes(new URL(LOCAL).hostname)) throw new Error("로컬 주소만 쓴다");
  const { DynamoDBClient, CreateTableCommand } = await import("@aws-sdk/client-dynamodb");
  const lib = await import("@aws-sdk/lib-dynamodb");
  const raw = new DynamoDBClient({ endpoint: LOCAL, region: "local", maxAttempts: 1, credentials: { accessKeyId: "local", secretAccessKey: "local" } });
  for (const TableName of [consents, tokens]) {
    await raw.send(new CreateTableCommand({ TableName, BillingMode: "PAY_PER_REQUEST", KeySchema: [{ AttributeName: "pk", KeyType: "HASH" }],
      AttributeDefinitions: [{ AttributeName: "pk", AttributeType: "S" }, { AttributeName: "grantId", AttributeType: "S" }],
      GlobalSecondaryIndexes: [{ IndexName: "grantId-index", KeySchema: [{ AttributeName: "grantId", KeyType: "HASH" }], Projection: { ProjectionType: "ALL" } }] }));
  }
  await raw.send(new CreateTableCommand({ TableName: accounts, BillingMode: "PAY_PER_REQUEST", KeySchema: [{ AttributeName: "accountId", KeyType: "HASH" }], AttributeDefinitions: [{ AttributeName: "accountId", AttributeType: "S" }] }));
  const doc = lib.DynamoDBDocumentClient.from(raw);
  return { consents, tokens, accounts, commands: lib, client: { config: { maxAttempts: 1 }, send: (c) => doc.send(c) } };
}

/** 운영 조립과 같은 부품(동의 저장소·열거·폐기·로그인 2단계)을 한 저장소 위에 붙인다. before(cmd)는 명령을 보내기 직전에 부른다. */
async function world({ before } = {}) {
  const b = await backend();
  const w = { t: T0, before };
  const client = { config: { maxAttempts: 1 }, send: async (cmd) => { if (w.before) await w.before(cmd); return b.client.send(cmd); } };
  const { commands } = b;
  const now = () => w.t;
  const nowMs = () => w.t * 1000;
  const get = async (TableName, pk) => (await b.client.send(new commands.GetCommand({ TableName, Key: { pk }, ConsistentRead: true })))?.Item;
  const put = (TableName, Item) => b.client.send(new commands.PutCommand({ TableName, Item }));
  const confirmRevoked = async (id) => { const g = await get(b.tokens, `Grant#${id}`); return !g || g.revoked === true; };
  const revokeGrant = (id, scope) => grants.revokeGrantRecord(id, scope); // 운영 조립과 같은 조건부 폐기
  const enumerate = createBacklinkEnumerator({ client, commands, grantTable: b.tokens, consentTable: b.consents });
  const familyComplete = createFamilyCompletion({ enumerate, confirmRevoked });
  const store = createConsentStore({ client, commands, tableName: b.consents, now, nowMs, syncState: SYNCED, familyComplete, grantTable: b.tokens });
  const service = createDisconnectService({ consent: store, familyRevoke: createFamilyRevoke({ enumerate, revokeGrant, confirmRevoked, listLostGrants: createLostConsentGrantLister({ client, commands, grantTable: b.tokens, consentTable: b.consents }) }), store: { client, commands, tableName: b.tokens }, now });
  const step2 = createHandoffStep2({ syncState: () => "synced", client, commands, stateTable: b.tokens, consentTable: b.consents, familyComplete, clock: now, nowMs });
  const grants = createDynamoAdapterFactory({ client, commands, tableName: b.tokens, now, grantBacklink: createGrantBacklink({ client, commands, tableName: b.consents, accountStatusTable: b.accounts, now, syncState: SYNCED }) })("Grant");
  const tx = (n) => `tx-619-${n}-0000000000`;
  const account = async () => (await b.client.send(new commands.GetCommand({ TableName: b.accounts, Key: { accountId: ACC }, ConsistentRead: true })))?.Item;
  const setAccount = (over = {}) => put(b.accounts, { accountId: ACC, accountStatus: "ACTIVE", devAiAccess: "GRANTED", ...over });
  await setAccount();
  return Object.assign(w, {
    store,
    setAccount,
    dropAccount: () => b.client.send(new commands.DeleteCommand({ TableName: b.accounts, Key: { accountId: ACC } })),
    consent: () => get(b.consents, consentKey(ACC, CLI)),
    putConsent: (item) => put(b.consents, { pk: consentKey(ACC, CLI), ...item }),
    history: () => get(b.tokens, grantHistoryKey(ACC, CLI)),
    putHistory: (over, { raw = false } = {}) => put(b.tokens, raw ? over
      : { pk: grantHistoryKey(ACC, CLI), model: "GrantHistory", accountId: ACC, clientId: CLI, version: "v-test", grants: { "g-test": over.ttl }, ...over }),
    dropHistory: () => b.client.send(new commands.DeleteCommand({ TableName: b.tokens, Key: { pk: grantHistoryKey(ACC, CLI) } })),
    dropGrant: (id) => b.client.send(new commands.DeleteCommand({ TableName: b.tokens, Key: { pk: `Grant#${id}` } })),
    putItem: (item) => put(b.tokens, item),
    dropConsent: () => b.client.send(new commands.DeleteCommand({ TableName: b.consents, Key: { pk: consentKey(ACC, CLI) } })),
    grant: (id) => get(b.tokens, `Grant#${id}`),
    drain: (grantIds) => drainRevokeRetries({ client, commands, tableName: b.tokens, grantIds, now }),
    revoke: (id, scope) => revokeGrant(id, scope),
    dropRetryMark: (id) => b.client.send(new commands.DeleteCommand({ TableName: b.tokens, Key: { pk: `RevokeRetry#${id}` } })),
    retryMark: (id) => get(b.tokens, `RevokeRetry#${id}`),
    putGrant: (id, consentedAt) => put(b.tokens, { pk: `Grant#${id}`, model: "Grant", accountId: ACC, clientId: CLI, consentedAt }),
    backlinkCheck: createBacklinkProof({ client, commands, grantTable: b.tokens, consentTable: b.consents, now }),
    enumerate: () => enumerate({ accountId: ACC, clientId: CLI }),
    disconnect: (disconnectKey = "k1") => service.consume({ accountId: ACC, clientId: CLI, disconnectKey }),
    /** 인가 시작. */
    begin: async (n) => {
      assert.equal((await store.markAuthorizationStart({ transactionId: tx(n), clientId: CLI, startedAt: w.t, expiresIn: 600 })).recorded, true);
      await put(b.tokens, { pk: `Interaction#u${n}`, scope: SCOPE });
    },
    /** 로그인·동의 핸드오프를 받아 동의를 기록한다. */
    finish: async (n, consentedAt = w.t) => step2.commit({
      cookieUid: `u${n}`, interactionUid: `u${n}`, transactionId: tx(n), accountId: ACC, clientId: CLI, consentedAt,
      consentRef: `ref-${n}`, resource: RES, scope: SCOPE, now: w.t, mcpRevokedAfter: (await account())?.mcpRevokedAfter,
    }),
    /** 재개 트랜잭션으로 발급을 예약하고 실제 어댑터로 Grant를 쓴다. */
    issue: async (n, bound, expiresIn = 90 * DAY) => {
      const transactionId = continuationTxId(tx(n));
      const at = await store.getAuthorizationTransaction(transactionId);
      const pin = await store.pinAuthorizationBinding({ transactionId, accountId: ACC, clientId: CLI, consentRef: bound.consentRef, consentedAt: bound.consentedAt, version: bound.consentVersion, epochAtStart: at.epochAtStart, selfTxId: tx(n) });
      if (!pin.pinned) return false;
      const b2 = { consentRef: bound.consentRef, consentedAt: bound.consentedAt, version: bound.consentVersion };
      if (!(await store.claimAuthorizationIssue({ transactionId, accountId: ACC, clientId: CLI, bound: b2 })).issued) return false;
      try {
        await grantConsentScope.run({ ...b2, transactionId }, () => grants.upsert(`g${n}`, { accountId: ACC, clientId: CLI }, expiresIn));
      } catch { return false; }
      return true;
    },
    epoch: () => get(b.consents, clientEpochKey(CLI)),
    authTx: (n) => get(b.consents, authTxKey(tx(n))),
  });
}

const isConsentWrite = (cmd) => cmd.input?.TransactItems?.some((i) => i.Update?.Key?.pk === consentKey(ACC, CLI));

describe("RPL-619 · 연결 이력이 없는 계정도 해제 뒤 새로 연결할 수 있다", () => {
  test("해제는 완료되고, 새 연결은 동의 기록부터 Grant 발급까지 성공한다", async () => {
    const w = await world();
    assert.equal((await w.disconnect()).status, "completed");
    assert.equal((await w.consent())[PROOF], true, "부재 확인 사실이 표시에 남는다");
    w.t += 60;
    await w.begin(1);
    w.t += 5;
    const bound = await w.finish(1);
    assert.equal(bound.ok, true);
    assert.equal(Object.hasOwn(await w.consent(), PROOF), false, "재동의가 부재 확인 기록을 지운다");
    assert.equal(await w.issue(1, bound), true);
    assert.ok(await w.grant("g1"));
  });

  test("record() 경로의 새 동의도 기록된다", async () => {
    const w = await world();
    await w.disconnect();
    w.t += 60;
    assert.deepEqual(await w.store.record({ accountId: ACC, clientId: CLI, resource: RES, consentedAt: w.t, consentRef: "r" }), { written: true, idempotent: false });
    assert.equal(Object.hasOwn(await w.consent(), PROOF), false, "재동의가 부재 확인 기록을 지운다");
  });

  test("해제를 여러 번 해도 부재 확인이 유지되고 새 연결이 된다", async () => {
    const w = await world();
    await w.disconnect("k1");
    w.t += 30;
    assert.equal((await w.disconnect("k2")).status, "completed");
    w.t += 60;
    await w.begin(1);
    w.t += 1;
    assert.equal((await w.finish(1)).ok, true);
  });

  test("새로 연결한 뒤의 해제는 Grant 목록으로 판정해 새 Grant를 폐기하고, 다시 연결할 수 있다", async () => {
    const w = await world();
    await w.disconnect("k1");
    w.t += 60;
    await w.begin(1);
    w.t += 1;
    assert.equal(await w.issue(1, await w.finish(1)), true);
    assert.deepEqual(await w.enumerate(), { complete: true, grants: [{ grantId: "g1", consentedAt: w.t }] }, "빈 목록으로 읽지 않는다");
    w.t += 60;
    assert.equal((await w.disconnect("k2")).status, "completed");
    assert.equal((await w.grant("g1")).revoked, true);
    w.t += 60;
    await w.begin(2);
    w.t += 1;
    assert.equal(await w.issue(2, await w.finish(2)), true);
    assert.equal((await w.grant("g1")).revoked, true, "폐기된 연결은 되살아나지 않는다");
  });
});

describe("RPL-619 · 부재가 확인되지 않은 표시는 계속 거부한다", () => {
  const marker = { disconnectedAt: T0 - 100, disconnectId: "dx-old", ttl: T0 + 90 * DAY, backlinkTracked: false, consentVersion: "v-old", changedAt: (T0 - 100) * 1000, changedBy: "" };
  const refuses = async (w, n = 1) => {
    assert.equal((await w.enumerate()).complete, false);
    await w.begin(n);
    w.t += 1;
    await assert.rejects(w.finish(n), Step2RejectedError);
  };

  test("확인 기록이 없는 옛 표시", async () => {
    const w = await world();
    await w.putConsent(marker);
    await refuses(w);
  });

  test("옛 표시에 다시 해제해도 확인 기록이 생기지 않는다", async () => {
    const w = await world();
    await w.putConsent(marker);
    assert.equal((await w.disconnect()).status, "incomplete");
    assert.equal((await w.consent())[PROOF], undefined);
    w.t += 60;
    await refuses(w);
  });

  test("확인 기록이 불리언 true가 아니면 인정하지 않는다", async () => {
    for (const bad of [false, "true", 1, null, { BOOL: true }]) {
      const w = await world();
      await w.putConsent({ ...marker, [PROOF]: bad });
      assert.equal((await w.enumerate()).complete, false, JSON.stringify(bad));
    }
  });

  test("확인 기록이 있어도 다른 값과 모순되면 인정하지 않는다", async () => {
    const cases = { "해제 시각 없음": { disconnectedAt: undefined }, "해제 시각 형식 오류": { disconnectedAt: "1" }, "동의 시각 형식 오류": { consentedAt: "1" }, "grantIds 형식 오류": { grantIds: "g" } };
    for (const [label, over] of Object.entries(cases)) {
      const w = await world();
      const item = { ...marker, [PROOF]: true, ...over };
      for (const k of Object.keys(item)) if (item[k] === undefined) delete item[k];
      await w.putConsent(item);
      assert.equal((await w.enumerate()).complete, false, label);
    }
  });

  test("연결했던 계정의 동의 기록이 사라지면(표시도 없음) 완료로 보지 않는다", async () => {
    const w = await world();
    await w.begin(1);
    w.t += 1;
    assert.equal(await w.issue(1, await w.finish(1)), true);
    await w.dropConsent();
    assert.deepEqual(await w.enumerate(), { complete: false, reason: "consent_record_absent" });
  });

  test("동의 기록 없이 Grant만 남은 상태는 활성화 전 백링크 점검이 FAIL로 잡는다", async () => {
    const w = await world();
    await w.putGrant("g-left", T0 - DAY);
    const failed = async (label) => {
      const r = await w.backlinkCheck();
      assert.deepEqual([r.verdict, r.missingCount, r.reason], ["FAIL", 1, undefined], label);
    };
    await failed("기록 없음");
    await w.disconnect();
    await failed("해제 표시가 생겨도 점검은 통과하지 않는다");
  });

  test("Grant가 살아 있는데 동의 기록만 사라지면 해제는 완료가 아니고 새 연결도 거부한다", async () => {
    const w = await world();
    await w.begin(1);
    w.t += 1;
    assert.equal(await w.issue(1, await w.finish(1)), true);
    await w.dropConsent();
    w.t += 60;
    for (const key of ["k1", "k2"]) {
      assert.equal((await w.disconnect(key)).status, "incomplete", "거짓 완료를 내지 않는다");
      assert.equal(Object.hasOwn(await w.consent(), PROOF), false);
      w.t += 60;
    }
    await refuses(w, 2);
  });

  test("발급 이력 테이블을 모르는 저장소는 부재 확인을 남기지 않는다", async () => {
    const b = await backend();
    const store = createConsentStore({ client: b.client, commands: b.commands, tableName: b.consents, now: () => T0, syncState: SYNCED });
    assert.equal((await store.disconnect({ accountId: ACC, clientId: CLI, disconnectedAt: T0, disconnectId: "d" })).markerWritten, true);
    assert.equal(Object.hasOwn(await store.get({ accountId: ACC, clientId: CLI }), PROOF), false);
  });

  test("발급 이력이 없거나 Grant보다 먼저 만료되면 활성화 전 점검이 FAIL이다", async () => {
    const w = await world();
    await w.begin(1);
    w.t += 1;
    assert.equal(await w.issue(1, await w.finish(1)), true);
    const { ttl } = await w.grant("g1");
    const verdict = async () => (({ verdict: v, missingCount, reason }) => [v, missingCount, reason])(await w.backlinkCheck());
    assert.deepEqual(await verdict(), ["PASS", 0, undefined]);
    const good = await w.history();
    await w.putHistory({ ...good, ttl: ttl - 1 });
    assert.deepEqual(await verdict(), ["FAIL", 1, undefined], "이력이 먼저 만료된다");
    for (const grants of [undefined, {}, { "g-other": ttl }, { g1: ttl - 1 }]) {
      const item = { ...good, grants };
      if (grants === undefined) delete item.grants;
      await w.putHistory(item, { raw: true });
      assert.deepEqual(await verdict(), ["FAIL", 1, undefined], `목록 ${JSON.stringify(grants)}`);
    }
    await w.putHistory({ ...good, grants: { "g-other": ttl } });
    w.t = ttl + 10;
    assert.deepEqual(await verdict(), ["FAIL", 1, undefined], "경계값은 아직 유효할 수 있다");
    w.t = ttl + 11;
    assert.deepEqual(await verdict(), ["PASS", 0, undefined], "만료가 확실히 지난 Grant는 목록 확인에서만 뺀다");
    await w.dropHistory();
    assert.deepEqual(await verdict(), ["FAIL", 1, undefined], "이력이 없다");
  });

  test("ttl이 없는 기존 기록 위에 쓴 표시는 부재 확인이 아니다", async () => {
    const w = await world();
    await w.putConsent({ accountId: ACC, clientId: CLI, resource: RES });
    assert.equal((await w.disconnect()).status, "incomplete");
    assert.equal((await w.consent())[PROOF], undefined);
  });
});

describe("RPL-619 · 발급 이력의 ttl은 가장 늦은 Grant 이상이고 줄지 않는다", () => {
  const reissue = async (w, n, expiresIn) => {
    w.t += 60;
    await w.begin(n);
    w.t += 1;
    const ok = await w.issue(n, await w.finish(n), expiresIn);
    return ok && (await w.grant(`g${n}`)).ttl;
  };

  test("더 긴 Grant는 늘리고, 더 짧은 Grant는 그대로 둔다", async () => {
    const w = await world();
    const first = await reissue(w, 1, 1000);
    assert.equal((await w.history()).ttl, first);
    const longer = await reissue(w, 2, 5000);
    assert.ok(longer > first);
    assert.equal((await w.history()).ttl, longer);
    const shorter = await reissue(w, 3, 100);
    assert.equal(typeof shorter, "number", "더 짧은 Grant도 발급된다");
    assert.equal((await w.grant("g3"))?.ttl, shorter, "Grant가 저장됐다");
    assert.ok(shorter < longer);
    assert.equal((await w.history()).ttl, longer, "줄지 않는다");
    assert.deepEqual((await w.history()).grants, { g1: first, g2: longer, g3: shorter }, "더 짧은 Grant도 목록에 더해진다");
  });

  test("발급 때 만료가 확실히 지난 항목(now > 값 + 10초)만 목록에서 뺀다", async () => {
    for (const [offset, kept] of [[9, true], [10, true], [11, false]]) {
      const w = await world();
      const expired = T0 + 1000;
      await w.putHistory({ ttl: T0 + 5000, grants: { "g-old": expired, "g-live": T0 + 5000 } });
      w.t = expired + offset - 61; // reissue가 발급 전에 61초를 쓴다
      assert.ok(await reissue(w, 1, 9000));
      assert.equal(w.t, expired + offset);
      assert.deepEqual(Object.keys((await w.history()).grants).sort(), [...(kept ? ["g-old"] : []), "g-live", "g1"].sort(), `${offset}초`);
    }
  });

  test("동시에 여러 번 발급해도 정상 요청은 모두 성공하고 모두 목록에 남는다", async () => {
    const w = await world();
    await reissue(w, 1, 1000);
    const N = 6;
    w.t += 60;
    const ready = [];
    for (let n = 2; n < 2 + N; n += 1) {
      await w.begin(n);
      w.t += 1;
      ready.push([n, await w.finish(n)]);
    }
    const results = await Promise.all(ready.map(([n, bound]) => w.issue(n, bound)));
    assert.deepEqual(results, ready.map(() => true));
    const all = ["g1", ...ready.map(([n]) => `g${n}`)].sort();
    assert.deepEqual(Object.keys((await w.history()).grants).sort(), all);
    assert.deepEqual([...(await w.consent()).grantIds].sort(), all);
    w.t += 60;
    assert.equal((await w.disconnect()).status, "completed");
    for (const id of all) assert.equal((await w.grant(id)).revoked, true, id);
  });

  test("이력이 저장소 크기 한도를 넘으면 Grant를 발급하지 않고 기존 목록을 유지한다", async () => {
    const w = await world();
    const until = T0 + 90 * DAY;
    const grants = Object.fromEntries(Array.from({ length: 1000 }, (_, i) => [`g-${String(i).padStart(4, "0")}-${"x".repeat(390)}`, until]));
    await w.putHistory({ ttl: until, grants });
    await w.begin(1);
    w.t += 1;
    const bound = await w.finish(1);
    // 이력을 한도 바로 아래까지 채워, Grant 하나를 더하면 넘게 한다.
    const fill = (n) => w.putHistory({ ttl: until, version: "v".repeat(22), grants: { ...grants, [`p${"x".repeat(n)}`]: until } });
    let lo = 0;
    let hi = 20_000;
    await fill(lo);
    await assert.rejects(fill(hi), /size/i);
    while (hi - lo > 1) {
      const mid = Math.floor((lo + hi) / 2);
      try { await fill(mid); lo = mid; } catch (err) { assert.match(err.message, /size/i); hi = mid; }
    }
    await fill(lo);
    const before = await w.history();
    let writes = 0;
    w.before = async (cmd) => { if (cmd.input?.TransactItems?.some((i) => i.Put?.Item?.pk === "Grant#g1")) writes += 1; };
    const lines = [];
    const original = console.log;
    console.log = (...a) => lines.push(a.join(" "));
    let ok;
    try { ok = await w.issue(1, bound); } finally { console.log = original; }
    assert.equal(ok, false);
    assert.equal(await w.grant("g1"), undefined);
    assert.deepEqual(await w.history(), before);
    assert.equal(writes, 1, "크기 초과는 다시 보내지 않는다");
    assert.ok(lines.some((l) => l.includes("oauth_grant_history_too_large")));
  });

  test("Grant의 ttl을 정할 수 없으면 Grant도 이력도 쓰지 않는다", async () => {
    const w = await world();
    assert.equal(await reissue(w, 1, null), false);
    assert.equal(await w.grant("g1"), undefined);
    assert.equal(await w.history(), undefined);
  });

  test("Grant가 저장되지 않으면 이력도 남지 않는다", async () => {
    const w = await world();
    await w.begin(1);
    w.t += 1;
    const bound = await w.finish(1);
    await w.disconnect();
    assert.equal(await w.issue(1, bound), false);
    assert.equal(await w.history(), undefined);
  });
});

describe("RPL-619 · 동의 기록이 사라진 뒤의 재연결은 이전 Grant 목록을 이어받는다", () => {
  const linkedIds = async (w) => [...((await w.consent())?.grantIds ?? [])].sort();
  const link = async (w, n) => {
    await w.begin(n);
    w.t += 1;
    assert.equal(await w.issue(n, await w.finish(n)), true, `연결 ${n}`);
    w.t += 60;
  };
  /** 연결한 뒤 동의 기록만 사라진 상태. */
  const lost = async () => {
    const w = await world();
    await link(w, 1);
    await w.dropConsent();
    return w;
  };

  /** 두 경로 중 하나로 동의를 쓴다. 썼으면 true, 일시 오류로 쓰지 않았으면 false다. */
  const consentVia = async (w, path, n) => {
    if (path === "record") return (await w.store.record({ accountId: ACC, clientId: CLI, resource: RES, consentedAt: w.t, consentRef: "r" })).written;
    try {
      return (await w.finish(n)).ok;
    } catch (err) {
      assert.equal(err.name, "StorageUnavailableError", "거부가 아니라 일시 오류다");
      return false;
    }
  };

  test("이력은 발급한 Grant를 모두 담는다", async () => {
    const w = await world();
    await link(w, 1);
    await link(w, 2);
    const { grants, version, ttl, ...rest } = await w.history();
    assert.deepEqual(grants, { g1: (await w.grant("g1")).ttl, g2: (await w.grant("g2")).ttl }, "값은 그 Grant의 ttl이다");
    assert.ok(Buffer.from(version, "base64url").length >= 16);
    assert.equal(ttl, Math.max(...Object.values(grants)));
    assert.deepEqual(rest, { pk: grantHistoryKey(ACC, CLI), model: "GrantHistory", accountId: ACC, clientId: CLI }, "인덱스 키 속성이 없다");
  });

  test("새 동의가 이전 목록을 이어받고, 해제는 이전 Grant까지 폐기한 뒤 완료한다", async () => {
    const w = await lost();
    await w.begin(2);
    w.t += 1;
    const bound = await w.finish(2);
    assert.deepEqual(await linkedIds(w), ["g1"], "동의를 쓰는 순간 이어받는다");
    assert.equal(await w.issue(2, bound), true);
    assert.deepEqual(await linkedIds(w), ["g1", "g2"]);
    w.t += 60;
    assert.equal((await w.disconnect()).status, "completed");
    for (const id of ["g1", "g2"]) assert.equal((await w.grant(id)).revoked, true, id);
    w.t += 60;
    await link(w, 3);
    assert.equal((await w.grant("g1")).revoked, true, "되살아나지 않는다");
  });

  test("새 Grant를 발급하기 전에 해제해도 이전 Grant를 폐기하고 완료한다", async () => {
    const w = await lost();
    await w.begin(2);
    w.t += 1;
    await w.finish(2);
    w.t += 60;
    assert.equal((await w.disconnect()).status, "completed");
    assert.equal((await w.grant("g1")).revoked, true);
  });

  test("record() 경로도 이전 목록을 이어받는다", async () => {
    const w = await lost();
    assert.equal((await w.store.record({ accountId: ACC, clientId: CLI, resource: RES, consentedAt: w.t, consentRef: "r" })).written, true);
    assert.deepEqual(await linkedIds(w), ["g1"]);
  });

  test("동의 기록이 두 번 사라져도 모든 Grant를 폐기한다", async () => {
    const w = await lost();
    await link(w, 2);
    await w.dropConsent();
    await link(w, 3);
    assert.equal((await w.disconnect()).status, "completed");
    for (const id of ["g1", "g2", "g3"]) assert.equal((await w.grant(id)).revoked, true, id);
  });

  test("이력이 없는 첫 연결의 새 동의에는 Grant 목록이 없다", async () => {
    const w = await world();
    await w.begin(1);
    w.t += 1;
    await w.finish(1);
    assert.equal(Object.hasOwn(await w.consent(), "grantIds"), false);
  });

  test("Grant가 이미 만료돼 지워지고 이력만 남은 사용자는 재연결과 해제가 모두 된다", async () => {
    const w = await lost();
    await w.dropGrant("g1");
    await link(w, 2);
    assert.equal((await w.disconnect()).status, "completed");
    assert.equal((await w.grant("g2")).revoked, true);
  });

  test("이어받은 뒤에는 활성화 전 점검이 PASS다", async () => {
    const w = await lost();
    assert.equal((await w.backlinkCheck()).verdict, "FAIL", "전제: 이어받기 전에는 목록에 없다");
    await link(w, 2);
    const { verdict, missingCount, reason } = await w.backlinkCheck();
    assert.deepEqual([verdict, missingCount, reason], ["PASS", 0, undefined]);
  });

  test("이력을 읽은 뒤 목록이 바뀌면(ttl은 같음) 다시 읽어 전체를 이어받는다", async () => {
    for (const path of ["step2", "record"]) {
      const w = await lost();
      await w.begin(2);
      w.t += 1;
      let done = false;
      w.before = async (cmd) => {
        if (!done && isConsentWrite(cmd)) { done = true; const h = await w.history(); await w.putHistory({ ...h, version: "changed", grants: { ...h.grants, "g-new": h.ttl } }); }
      };
      assert.equal(await consentVia(w, path, 2), true, path);
      w.before = undefined;
      assert.equal(done, true);
      assert.deepEqual(await linkedIds(w), ["g-new", "g1"], path);
    }
  });

  const badHistories = {
    "목록 없음": { grants: undefined }, "빈 목록": { grants: {} }, "목록이 Set": { grants: new Set(["g1"]) }, "목록이 배열": { grants: ["g1"] }, "값이 숫자가 아님": { grants: { g1: "1" } },
    "version 없음": { version: undefined }, "version이 빔": { version: "" }, "ttl 없음": { ttl: undefined }, "ttl이 문자열": { ttl: "1" },
  };
  const spoil = async (w, over) => {
    const h = { ...(await w.history()), ...over };
    for (const k of Object.keys(h)) if (h[k] === undefined) delete h[k];
    await w.putHistory(h, { raw: true });
    return JSON.stringify(await w.history());
  };

  test("이력을 읽을 수 없으면 새 동의를 쓰지 않는다", async () => {
    for (const path of ["step2", "record"]) {
      for (const [label, over] of Object.entries(badHistories)) {
        const w = await lost();
        const before = await spoil(w, over);
        await w.begin(2);
        w.t += 1;
        assert.equal(await consentVia(w, path, 2), false, `${path} ${label}`);
        assert.equal(await w.consent(), undefined, `${path} ${label}`);
        assert.equal(JSON.stringify(await w.history()), before, "이력을 덮어쓰지 않는다");
      }
      const w = await lost();
      await w.begin(2);
      w.t += 1;
      w.before = async (cmd) => { if (cmd.input?.Key?.pk === grantHistoryKey(ACC, CLI)) throw new Error("read"); };
      assert.equal(await consentVia(w, path, 2), false, `${path} 읽기 실패`);
      w.before = undefined;
      assert.equal(await w.consent(), undefined);
    }
  });

  test("이력을 읽을 수 없으면 Grant도 발급하지 않는다", async () => {
    for (const [label, over] of Object.entries(badHistories)) {
      const w = await world();
      await link(w, 1);
      const before = await spoil(w, over);
      await w.begin(2);
      w.t += 1;
      assert.equal(await w.issue(2, await w.finish(2)), false, label);
      assert.equal(await w.grant("g2"), undefined, label);
      assert.deepEqual(await linkedIds(w), ["g1"], label);
      assert.equal(JSON.stringify(await w.history()), before, "이력을 덮어쓰지 않는다");
    }
  });

  test("이력이 계속 바뀌면 제한된 횟수 뒤에 멈추고 아무것도 쓰지 않는다", async () => {
    for (const path of ["step2", "record"]) {
      const w = await lost();
      await w.begin(2);
      w.t += 1;
      let n = 0;
      w.before = async (cmd) => { if (isConsentWrite(cmd)) { n += 1; await w.putHistory({ ...(await w.history()), version: `c${n}` }); } };
      assert.equal(await consentVia(w, path, 2), false, path);
      w.before = undefined;
      assert.equal(n, 3, path);
      assert.equal(await w.consent(), undefined);
    }
  });

  test("이미 있는 동의는 이력에서 다시 이어받지 않는다", async () => {
    const w = await world();
    await link(w, 1);
    const h = await w.history();
    await w.putHistory({ ...h, grants: { ...h.grants, "g-other": h.ttl } });
    w.t += 9 * 3600; // 재사용 상한(8시간)을 넘겨 동의를 갱신한다
    await w.begin(2);
    w.t += 1;
    assert.equal((await w.finish(2)).renewed, true);
    assert.deepEqual(await linkedIds(w), ["g1"]);
  });

  test("이미 폐기된 Grant를 이어받아도 되살아나지 않고 해제는 완료된다", async () => {
    const w = await world();
    await link(w, 1);
    assert.equal((await w.disconnect("k1")).status, "completed");
    await w.dropConsent();
    w.t += 60;
    await link(w, 2);
    assert.deepEqual(await linkedIds(w), ["g1", "g2"]);
    assert.equal((await w.grant("g1")).revoked, true);
    assert.equal((await w.disconnect("k2")).status, "completed");
    for (const id of ["g1", "g2"]) assert.equal((await w.grant(id)).revoked, true, id);
  });

  test("새 동의와 해제가 겹치면 거부하거나 이전 Grant를 폐기한 뒤에만 완료한다", async () => {
    for (const first of ["disconnect", "consent"]) {
      const w = await lost();
      await w.begin(2);
      w.t += 1;
      let inner;
      w.before = async (cmd) => {
        if (inner === undefined && isConsentWrite(cmd)) { inner = null; inner = first === "disconnect" ? await w.disconnect() : await w.finish(2); }
      };
      if (first === "disconnect") {
        await assert.rejects(w.finish(2), Step2RejectedError);
        assert.equal(inner.status, "incomplete");
      } else {
        assert.equal((await w.disconnect()).status, "completed");
        assert.equal((await w.grant("g1")).revoked, true);
      }
      assert.equal(Object.hasOwn(await w.consent(), PROOF), false);
    }
  });
});

describe("RPL-619 · 동의 기록이 사라진 뒤 바로 해제하면 이전 권한은 폐기하고 미완료로 답한다", () => {
  /** g1·g2를 발급한 뒤 동의 기록만 사라진 상태. */
  const lost2 = async () => {
    const w = await world();
    for (const n of [1, 2]) {
      await w.begin(n);
      w.t += 1;
      assert.equal(await w.issue(n, await w.finish(n)), true);
      w.t += 60;
    }
    await w.dropConsent();
    return w;
  };
  const isRevoke = (cmd, id) => cmd.input?.Key?.pk === `Grant#${id}` && cmd.input?.UpdateExpression !== undefined;
  const unproven = async (w) => {
    const rec = await w.consent();
    assert.deepEqual([rec.grantIds, rec[PROOF], rec.consentedAt], [undefined, undefined, undefined], "완료 근거가 될 값을 표시에 남기지 않는다");
  };

  test("이전 권한을 모두 폐기해도 미완료이고 재동의는 거부된다", async () => {
    const w = await lost2();
    for (const key of ["k1", "k1", "k2"]) {
      assert.equal((await w.disconnect(key)).status, "incomplete", key);
      for (const id of ["g1", "g2"]) assert.equal((await w.grant(id)).revoked, true, `${key} ${id}`);
      await unproven(w);
      w.t += 1;
    }
    w.t += 60;
    await w.begin(3);
    w.t += 1;
    await assert.rejects(w.finish(3), Step2RejectedError);
    assert.equal((await w.store.record({ accountId: ACC, clientId: CLI, resource: RES, consentedAt: w.t, consentRef: "r" })).written, false);
  });

  test("일부 폐기가 실패하면 나머지는 폐기하고, 같은 키와 새 키 모두 남은 것을 다시 폐기한다", async () => {
    for (const again of ["k1", "k2"]) {
      const w = await lost2();
      w.before = async (cmd) => { if (isRevoke(cmd, "g1")) throw new Error("boom"); };
      assert.equal((await w.disconnect("k1")).status, "incomplete");
      w.before = undefined;
      assert.equal((await w.grant("g1")).revoked, undefined, "전제: 폐기 실패");
      assert.equal((await w.grant("g2")).revoked, true, "나머지는 폐기된다");
      assert.equal((await w.retryMark("g1")).retryReason, "disconnect", "재시도 표식이 남는다");
      w.t += 30;
      assert.equal((await w.disconnect(again)).status, "incomplete", again);
      assert.equal((await w.grant("g1")).revoked, true, again);
      await unproven(w);
    }
  });

  test("해제 표시를 저장하지 못하면 폐기를 시작하지 않는다", async () => {
    const w = await lost2();
    w.before = async (cmd) => {
      const writes = [cmd.input, ...(cmd.input?.TransactItems ?? []).map((i) => i.Update)];
      if (writes.some((u) => u?.UpdateExpression && u.Key?.pk === consentKey(ACC, CLI))) throw new Error("boom");
    };
    assert.equal((await w.disconnect()).status, "incomplete");
    w.before = undefined;
    assert.equal(await w.consent(), undefined);
    for (const id of ["g1", "g2"]) assert.equal((await w.grant(id)).revoked, undefined, id);
  });

  test("이력은 해제 표시를 저장한 뒤에 읽는다", async () => {
    const w = await lost2();
    let marked;
    w.before = async (cmd) => {
      if (cmd.input?.Key?.pk === grantHistoryKey(ACC, CLI) && marked === undefined) marked = (await w.consent())?.disconnectedAt !== undefined;
    };
    await w.disconnect();
    assert.equal(marked, true);
  });

  test("다른 계정·클라이언트의 Grant와 해제 범위 뒤의 Grant는 폐기하지 않는다", async () => {
    const w = await lost2();
    const h = await w.history();
    const g = await w.grant("g1");
    const others = { "g-acc": { accountId: "acct-other" }, "g-cli": { clientId: "client-other" }, "g-late": { consentedAt: w.t + 3600 } };
    for (const [id, over] of Object.entries(others)) await w.putItem({ ...g, pk: `Grant#${id}`, ...over });
    await w.putHistory({ ...h, grants: { ...Object.fromEntries(Object.keys(others).map((id) => [id, h.ttl])), ...h.grants } });
    assert.equal((await w.disconnect()).status, "incomplete");
    for (const id of Object.keys(others)) assert.equal((await w.grant(id)).revoked, undefined, id);
    for (const id of ["g1", "g2"]) assert.equal((await w.grant(id)).revoked, true, id);
  });

  test("동의 시각이 없는 옛 Grant도 폐기하고, 실패하면 예약 재시도가 같은 조건으로 폐기한다", async () => {
    const undated = async () => {
      const w = await lost2();
      const { consentedAt, ...old } = await w.grant("g1");
      assert.equal(typeof consentedAt, "number");
      await w.putItem(old);
      return w;
    };
    const w = await undated();
    assert.equal((await w.disconnect()).status, "incomplete");
    for (const id of ["g1", "g2"]) assert.equal((await w.grant(id)).revoked, true, id);

    const r = await undated();
    r.before = async (cmd) => { if (isRevoke(cmd, "g1")) throw new Error("boom"); };
    assert.equal((await r.disconnect()).status, "incomplete");
    r.before = undefined;
    assert.equal((await r.grant("g1")).revoked, undefined, "전제: 폐기 실패");
    assert.equal((await r.retryMark("g1")).scope.includeUndated, true);
    r.t += 3600;
    await r.drain(["g1"]);
    assert.equal((await r.grant("g1")).revoked, true);
    assert.equal(await r.retryMark("g1"), undefined);
  });

  test("다른 폐기 경로의 범위 조건은 그대로다", () => {
    const scope = { accountId: ACC, clientId: CLI, disconnectedAt: 1 };
    assert.equal(revokeUpdateInput("t", "g", scope).ConditionExpression, "attribute_exists(#pk) AND #aid = :acc AND #cid = :cli AND #ca <= :d");
    assert.equal(revokeScopeOf(scope).includeUndated, undefined);
  });

  test("이력을 읽지 못하거나 형식이 틀리면 폐기하지 않고 미완료로만 답하며, 로그에 식별자가 없다", async () => {
    const w = await lost2();
    w.before = async (cmd) => { if (cmd.constructor.name === "GetCommand" && cmd.input.Key.pk === grantHistoryKey(ACC, CLI)) throw new Error("read"); };
    assert.equal((await w.disconnect()).status, "incomplete");
    w.before = undefined;
    const bad = await lost2();
    await bad.putHistory({ ...(await bad.history()), version: "" });
    const lines = [];
    const original = console.log;
    console.log = (...a) => lines.push(a.join(" "));
    let status;
    try { ({ status } = await bad.disconnect()); } finally { console.log = original; }
    assert.equal(status, "incomplete");
    assert.ok(lines.some((l) => l.includes("oauth_grant_history_invalid")));
    assert.deepEqual(lines.map((l) => JSON.parse(l)), [{ level: "error", event: "oauth_grant_history_invalid" }], "고정 코드만 남긴다(식별자·해시 없음)");
    console.log = () => { throw new Error("log"); };
    let again;
    try { again = await bad.disconnect("k2"); } finally { console.log = original; }
    assert.equal(again.status, "incomplete", "로그 실패가 결과를 바꾸지 않는다");
    for (const x of [w, bad]) assert.equal((await x.grant("g1")).revoked, undefined);
  });
});

describe("RPL-619 · 일반 해제는 동의 시각이 없는 옛 Grant도 폐기한다", () => {
  const D = 200;
  const KEYS = { disconnectId: "dx", disconnectKey: "DisconnectOp#dx" };
  /** g1(시각 없음)·g2가 있는 살아 있는 동의. */
  const mixed = async () => {
    const w = await world();
    for (const n of [1, 2]) {
      await w.begin(n);
      w.t += 1;
      assert.equal(await w.issue(n, await w.finish(n)), true);
      w.t += 60;
    }
    const { consentedAt, ...old } = await w.grant("g1");
    assert.equal(typeof consentedAt, "number");
    await w.putItem(old);
    return w;
  };
  const failRevoke = (w, id) => { w.before = async (cmd) => { if (cmd.input?.Key?.pk === `Grant#${id}` && cmd.input?.UpdateExpression) throw new Error("boom"); }; };

  test("모두 폐기한 뒤에만 완료로 답한다", async () => {
    const w = await mixed();
    assert.equal((await w.disconnect()).status, "completed");
    for (const id of ["g1", "g2"]) assert.equal((await w.grant(id)).revoked, true, id);
  });

  test("폐기를 확인하지 못하면 미완료이고, 예약 재시도와 같은 키 재시도가 마저 폐기한다", async () => {
    for (const by of ["drain", "same key"]) {
      const w = await mixed();
      failRevoke(w, "g1");
      assert.equal((await w.disconnect()).status, "incomplete", by);
      w.before = undefined;
      assert.equal((await w.retryMark("g1")).scope.includeUndated, true);
      w.t += 3600;
      if (by === "drain") await w.drain(["g1"]);
      assert.equal((await w.disconnect()).status, "completed", by);
      for (const id of ["g1", "g2"]) assert.equal((await w.grant(id)).revoked, true, `${by} ${id}`);
    }
  });

  test("같은 해제의 재시도 표식에 시각 없는 폐기 조건이 빠져 있으면 더하고, 있으면 끄지 않는다", async () => {
    const w = await mixed();
    failRevoke(w, "g1");
    const scope = { accountId: ACC, clientId: CLI, disconnectedAt: w.t, ...KEYS };
    await assert.rejects(w.revoke("g1", scope));
    const first = await w.retryMark("g1");
    assert.equal(first.scope.includeUndated, undefined);
    await assert.rejects(w.revoke("g1", { ...scope, includeUndated: true }));
    const second = await w.retryMark("g1");
    assert.deepEqual(second.scope, { ...scope, includeUndated: true });
    assert.equal(second.ver, first.ver + 1, "예약 재시도가 옛 범위로 표식을 지우지 못하게 버전이 오른다");
    await assert.rejects(w.revoke("g1", scope));
    assert.equal((await w.retryMark("g1")).scope.includeUndated, true, "끄지 않는다");
    await assert.rejects(w.revoke("g1", { ...scope, includeUndated: true, disconnectId: "dy", disconnectKey: "DisconnectOp#dy" }), { name: "RevokeRetryConflictError" });
    assert.equal((await w.retryMark("g1")).disconnectId, "dx", "다른 해제의 표식은 바꾸지 않는다");
    w.before = undefined;
    w.t += 3600;
    await w.drain(["g1"]);
    assert.equal((await w.grant("g1")).revoked, true);
  });

  test("범위를 더하는 사이 표식이 사라지면 조용히 넘기지 않는다", async () => {
    const w = await mixed();
    failRevoke(w, "g1");
    const scope = { accountId: ACC, clientId: CLI, disconnectedAt: w.t, ...KEYS };
    await assert.rejects(w.revoke("g1", scope));
    w.before = async (cmd) => {
      if (cmd.input?.Key?.pk === "Grant#g1" && cmd.input?.UpdateExpression) throw new Error("boom");
      if (cmd.input?.Key?.pk === "RevokeRetry#g1" && cmd.input?.UpdateExpression) await w.dropRetryMark("g1");
    };
    await assert.rejects(w.revoke("g1", { ...scope, includeUndated: true }), { name: "RevokeRetryConflictError" });
  });

  test("시각이 있는 Grant에는 기존 폐기 조건을 그대로 쓴다", async () => {
    const calls = [];
    const familyRevoke = createFamilyRevoke({
      enumerate: async () => ({ complete: true, grants: [{ grantId: "old", undated: true }, { grantId: "dated", consentedAt: 100 }] }),
      revokeGrant: async (id, scope) => { calls.push([id, scope]); },
      confirmRevoked: async () => true,
    });
    const scope = { accountId: ACC, clientId: CLI, disconnectedAt: D, ...KEYS };
    assert.equal((await familyRevoke(scope)).ok, true);
    assert.deepEqual(calls, [["old", { ...scope, includeUndated: true }], ["dated", scope]]);
  });

  test("확인 전용 검사는 어떤 Grant도 폐기하지 않는다", async () => {
    const run = async (listed) => {
      const calls = [];
      const familyRevoke = createFamilyRevoke({
        enumerate: async () => listed,
        revokeGrant: async (id) => { calls.push(id); },
        confirmRevoked: async () => false,
        listLostGrants: async () => { calls.push("list"); return ["g1"]; },
      });
      const r = await familyRevoke({ accountId: ACC, clientId: CLI, disconnectedAt: D, ...KEYS, verifyOnly: true });
      return [r.ok, calls];
    };
    assert.deepEqual(await run({ complete: false, reason: "grant_ids_malformed" }), [false, []]);
    assert.deepEqual(await run({ complete: true, grants: [{ grantId: "g1", undated: true }] }), [false, []]);
  });
});

describe("RPL-619 · 동의 2단계의 재시도 범위", () => {
  const ready = async () => {
    const w = await world();
    await w.begin(1);
    w.t += 1;
    return w;
  };
  const cancel = (codes) => Object.assign(new Error("cancelled"), { name: "TransactionCanceledException", CancellationReasons: codes.map((Code) => ({ Code })) });

  test("겹치기만 했으면 다시 해서 성공한다", async () => {
    const w = await ready();
    let n = 0;
    w.before = async (cmd) => { if (isConsentWrite(cmd) && (n += 1) === 1) throw cancel(cmd.input.TransactItems.map(() => "TransactionConflict")); };
    assert.equal((await w.finish(1)).ok, true);
    assert.equal(n, 2);
  });

  test("다시 하는 동안 신선도를 넘기면 쓰지 않고 거부한다", async () => {
    const w = await ready();
    let n = 0;
    w.before = async (cmd) => { if (isConsentWrite(cmd) && (n += 1) === 1) { w.t += 71; throw cancel(cmd.input.TransactItems.map(() => "TransactionConflict")); } };
    await assert.rejects(w.finish(1), Step2RejectedError);
    assert.equal(n, 1);
    assert.equal(await w.consent(), undefined);
  });

  test("다시 하는 동안 인가 거래가 만료되면 쓰지 않고 거부한다", async () => {
    const w = await ready();
    w.t = (await w.authTx(1)).expiresAt - 1; // 동의 자체는 신선하다
    let n = 0;
    w.before = async (cmd) => { if (isConsentWrite(cmd) && (n += 1) === 1) { w.t += 2; throw cancel(cmd.input.TransactItems.map(() => "TransactionConflict")); } };
    await assert.rejects(w.finish(1), Step2RejectedError);
    assert.equal(n, 1, "만료 뒤에는 쓰기를 보내지 않는다");
    assert.equal(await w.consent(), undefined);
  });

  test("인가 거래·상호작용 조건이 실패하면 다시 하지 않고 거부한다", async () => {
    for (const pick of [(i) => i.Update?.Key?.pk?.startsWith("Interaction#"), (i) => i.Update?.Key?.pk?.startsWith("AuthTx#")]) {
      const w = await ready();
      let n = 0;
      w.before = async (cmd) => {
        if (!isConsentWrite(cmd)) return;
        n += 1;
        // 이력 조건이 함께 실패해도 다시 하지 않는다.
        throw cancel(cmd.input.TransactItems.map((i) => (pick(i) || i.ConditionCheck?.Key?.pk === grantHistoryKey(ACC, CLI) ? "ConditionalCheckFailed" : "None")));
      };
      await assert.rejects(w.finish(1), Step2RejectedError);
      assert.equal(n, 1);
    }
  });

  test("발급이 다른 트랜잭션과 겹치기만 했으면 다시 해서 성공하고, 계속 겹치면 제한된 횟수 뒤에 멈춘다", async () => {
    for (const times of [2, Infinity]) {
      const w = await ready();
      const bound = await w.finish(1);
      let n = 0;
      w.before = async (cmd) => { if (cmd.input?.TransactItems?.some((i) => i.Put?.Item?.pk === "Grant#g1") && (n += 1) <= times) throw cancel(cmd.input.TransactItems.map(() => "TransactionConflict")); };
      assert.equal(await w.issue(1, bound), times === 2);
      assert.equal(n, times === 2 ? 3 : 10);
    }
  });
});

describe("RPL-619 · 해제와 연결의 경쟁", () => {
  test("해제 전에 시작한 연결은 기록이 없었어도 해제 뒤 끝낼 수 없다", async () => {
    for (const late of [1, 60]) {
      const w = await world();
      await w.begin(1);
      w.t += 1;
      const consentedAt = w.t;
      w.t += 1;
      assert.equal((await w.disconnect()).status, "completed");
      w.t += late;
      await assert.rejects(w.finish(1, consentedAt), Step2RejectedError, "해제 전 동의");
      await assert.rejects(w.finish(1), Step2RejectedError, "해제 뒤 동의라도 옛 요청");
      assert.equal((await w.authTx(1)).closedAt, undefined);
      assert.equal((await w.consent()).consentedAt, undefined);
    }
  });

  test("부재를 읽은 뒤 동의가 먼저 저장되면 부재 확인을 남기지 않고, 그 동의로는 발급하지 못한다", async () => {
    const w = await world();
    await w.begin(1);
    w.t += 1;
    let bound;
    w.before = async (cmd) => {
      if (bound === undefined && isConsentWrite(cmd)) { bound = null; bound = await w.finish(1); }
    };
    const r = await w.disconnect();
    w.before = undefined;
    assert.equal(bound.ok, true, "전제: 연결이 먼저 저장됐다");
    assert.equal((await w.consent())[PROOF], undefined);
    assert.equal(r.status, "completed", "추적 중인 동의에 Grant 0개");
    assert.equal(await w.issue(1, bound), false);
    assert.equal(await w.grant("g1"), undefined);
  });

  test("해제가 부재를 읽은 뒤 발급 이력이 먼저 저장되면 부재 확인을 남기지 않는다", async () => {
    const w = await world();
    let done = false;
    w.before = async (cmd) => {
      if (!done && isConsentWrite(cmd)) { done = true; await w.putHistory({ ttl: w.t + DAY }); }
    };
    assert.equal((await w.disconnect()).status, "incomplete");
    assert.equal(done, true);
    assert.equal(Object.hasOwn(await w.consent(), PROOF), false);
  });

  test("연결이 부재를 읽은 뒤 해제가 먼저 저장되면 연결은 거부되고 표시는 그대로다", async () => {
    const w = await world();
    await w.begin(1);
    w.t += 1;
    let r;
    w.before = async (cmd) => {
      if (r === undefined && isConsentWrite(cmd)) { r = null; r = await w.disconnect(); }
    };
    await assert.rejects(w.finish(1), Step2RejectedError);
    w.before = undefined;
    assert.equal(r.status, "completed");
    const rec = await w.consent();
    assert.equal(rec[PROOF], true);
    assert.equal(rec.consentedAt, undefined);
  });

  test("동시에 실행해도 해제가 완료되면 해제 전 연결로 만든 유효한 Grant가 남지 않는다", async () => {
    for (let i = 0; i < (LOCAL ? 40 : 10); i += 1) {
      const w = await world();
      await w.begin(1);
      w.t += 1;
      const connect = w.finish(1).then((bound) => w.issue(1, bound), () => false);
      const wait = i % 4;
      const release = (async () => { for (let k = 0; k < wait * 3; k += 1) await new Promise((res) => setImmediate(res)); return w.disconnect(); })();
      // 경합으로 저장소 충돌이 나면 해제는 던지거나 미완료다. 그때는 같은 키로 다시 한다(계약의 재시도 경로).
      await Promise.allSettled([connect, release]);
      const again = await w.disconnect();
      assert.equal(again.status, "completed", `회차 ${i}`);
      const g = await w.grant("g1");
      assert.ok(g === undefined || g.revoked === true, `회차 ${i}: 해제 뒤 유효한 Grant가 남았다`);
      w.t += 60;
      await w.begin(2);
      w.t += 1;
      assert.equal(await w.issue(2, await w.finish(2)), true, `회차 ${i}: 새 연결`);
    }
  });
});

describe("RPL-619 · 해제 시작 기록의 정리 시각", () => {
  test("ttl은 판정 만료(expiresAt)보다 10초 늦다", async () => {
    const b = await backend();
    const uid = "U".repeat(43);
    const start = createDisconnectStart({ clientId: CLI, client: b.client, commands: b.commands, tableName: b.tokens, now: () => T0, returnUrl: "https://fe.example.test/done", newUid: () => uid });
    assert.equal((await start({ method: "GET", query: `clientId=${CLI}&disconnectKey=k1`, headers: {} })).statusCode, 303);
    const item = (await b.client.send(new b.commands.GetCommand({ TableName: b.tokens, Key: { pk: `${DISCONNECT_INTERACTION_PREFIX}${uid}` }, ConsistentRead: true }))).Item;
    assert.equal(item.expiresAt, T0 + 600);
    assert.equal(item.ttl, T0 + 610);
  });
});

describe("RPL-631 · 비밀번호 재설정과 회수 뒤의 연결 판정", () => {
  const consented = async () => {
    const w = await world();
    await w.begin(1);
    return { w, bound: await w.finish(1) };
  };
  const refused = async (w, bound) => {
    assert.equal(await w.issue(1, bound), false);
    assert.equal(await w.grant("g1"), undefined, "Grant가 없다");
    assert.equal(await w.history(), undefined, "발급 이력이 없다");
    assert.equal((await w.consent()).grantIds, undefined, "동의 기록에 Grant가 연결되지 않는다");
  };
  const CASES = {
    "차단 시각이 동의보다 뒤": (w) => w.setAccount({ mcpRevokedAfter: w.t + 10 }),
    "차단 시각이 동의와 같음": (w) => w.setAccount({ mcpRevokedAfter: w.t }),
    "차단 시각의 형식이 다름": (w) => w.setAccount({ mcpRevokedAfter: String(w.t - 1) }),
    "정지": (w) => w.setAccount({ accountStatus: "SUSPENDED" }),
    "탈퇴": (w) => w.setAccount({ accountStatus: "WITHDRAWN" }),
    "이용 권한 회수": (w) => w.setAccount({ devAiAccess: "REVOKED" }),
    "계정 상태 행 없음": (w) => w.dropAccount(),
  };
  for (const [name, change] of Object.entries(CASES)) {
    test(`동의 뒤 계정이 바뀌면 Grant를 쓰지 않는다: ${name}`, async () => {
      const { w, bound } = await consented();
      await change(w);
      await refused(w, bound);
    });
  }

  test("차단 시각이 동의보다 1초 앞이면 발급한다", async () => {
    const { w, bound } = await consented();
    await w.setAccount({ mcpRevokedAfter: w.t - 1 });
    assert.equal(await w.issue(1, bound), true);
    assert.ok(await w.grant("g1"));
  });

  test("계정 상태 행이 다른 쓰기와 겹치기만 했으면 다시 보내 발급한다", async () => {
    const { w, bound } = await consented();
    let hit = 0;
    w.before = (cmd) => {
      const items = cmd.input?.TransactItems;
      if (hit > 0 || !items?.some((i) => i.Put?.Item?.pk === "Grant#g1")) return;
      hit += 1;
      assert.equal(items.at(-1).ConditionCheck?.Key?.accountId, ACC, "계정 상태 조건은 마지막 항목이다");
      throw Object.assign(new Error("cancelled"), { name: "TransactionCanceledException", CancellationReasons: items.map((_, i) => ({ Code: i === items.length - 1 ? "TransactionConflict" : "None" })) });
    };
    assert.equal(await w.issue(1, bound), true);
    assert.equal(hit, 1);
  });

  test("재설정 뒤 새로 동의하면 8시간 안이어도 옛 동의에 묶이지 않고 다시 연결된다", async () => {
    const { w, bound } = await consented();
    assert.equal(await w.issue(1, bound), true);
    w.t += 60;
    await w.setAccount({ mcpRevokedAfter: w.t + 10 });
    w.t += 11;
    await w.begin(2);
    const again = await w.finish(2);
    assert.equal(again.renewed, true);
    assert.equal(again.consentedAt, w.t);
    assert.equal(await w.issue(2, again), true);
    assert.equal((await w.grant("g2")).consentedAt, w.t);
  });

  test("차단 시각보다 뒤인 동의는 지금처럼 그대로 재사용한다", async () => {
    const { w, bound } = await consented();
    await w.setAccount({ mcpRevokedAfter: w.t - 1 });
    w.t += 60;
    await w.begin(2);
    const again = await w.finish(2);
    assert.equal(again.renewed, false);
    assert.equal(again.consentVersion, bound.consentVersion);
    assert.equal(await w.issue(2, again), true);
  });

  test("재설정 → 새 동의 → 해제: 옛 Grant와 새 Grant가 모두 폐기되고 백링크 점검이 통과한다(P-T20)", async () => {
    const { w, bound } = await consented();
    assert.equal(await w.issue(1, bound), true);
    w.t += 60;
    await w.setAccount({ mcpRevokedAfter: w.t + 10 });
    w.t += 11;
    await w.begin(2);
    assert.equal(await w.issue(2, await w.finish(2)), true);
    assert.equal((await w.backlinkCheck()).verdict, "PASS", "새 동의가 옛 Grant 목록을 잃지 않는다");
    w.t += 60;
    assert.equal((await w.disconnect()).status, "completed");
    assert.equal((await w.grant("g1")).revoked, true, "옛 Grant");
    assert.equal((await w.grant("g2")).revoked, true, "새 Grant");
    assert.equal((await w.backlinkCheck()).verdict, "PASS");
  });

  test("재설정 직후 해제하면 Grant가 폐기되고, 차단 시각이 지난 새 동의로 다시 연결된다(P-T20)", async () => {
    const { w, bound } = await consented();
    assert.equal(await w.issue(1, bound), true);
    w.t += 60;
    await w.setAccount({ mcpRevokedAfter: w.t + 10 });
    assert.equal((await w.disconnect()).status, "completed");
    assert.equal((await w.grant("g1")).revoked, true);
    assert.equal((await w.backlinkCheck()).verdict, "PASS");
    w.t += 11;
    await w.begin(2);
    assert.equal(await w.issue(2, await w.finish(2)), true);
    assert.equal((await w.grant("g2")).revoked, undefined);
    assert.equal((await w.backlinkCheck()).verdict, "PASS");
  });

  test("Grant 쓰기 직전에 차단 시각이 올라가면 발급을 거부한다(P-T19d)", async () => {
    const { w, bound } = await consented();
    let raised = 0;
    w.before = async (cmd) => {
      if (raised > 0 || !cmd.input?.TransactItems?.some((i) => i.Put?.Item?.pk === "Grant#g1")) return;
      raised += 1;
      await w.setAccount({ mcpRevokedAfter: w.t + 10 });
    };
    await refused(w, bound);
    assert.equal(raised, 1, "전제: 쓰기 직전에 바뀌었다");
  });
});
