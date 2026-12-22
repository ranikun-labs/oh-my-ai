// 연결 해제 뒤 재연결 문제 (RPL-619). 해제 표시가 "동의 기록 부재 확인"을 담을 때만 유효한 Grant가 없는 것으로 본다(계약 §10.2.a S6).
// 기본은 가짜 저장소로 돈다. OAUTH_TEST_DYNAMODB_LOCAL=http://127.0.0.1:<port>를 주면 같은 시험을 DynamoDB Local에서 돌린다.
// 로컬 주소가 아니면 거부한다(실제 AWS에 쓰지 않는다).
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { describe, test } from "node:test";
import { createBacklinkEnumerator, createBacklinkProof } from "../oauth/backlink-proof.mjs";
import {
  authTxKey, clientEpochKey, consentKey, continuationTxId, createConsentStore, createFamilyCompletion, createGrantBacklink,
} from "../oauth/consent-store.mjs";
import { createDynamoAdapterFactory, grantConsentScope, grantHistoryKey } from "../oauth/dynamo-adapter.mjs";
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

async function backend() {
  const consents = `t619-consent-${crypto.randomUUID()}`;
  const tokens = `t619-token-${crypto.randomUUID()}`;
  if (!LOCAL) {
    const ddb = createFakeDynamo({ schemas: { [consents]: Object.freeze(["pk"]), [tokens]: Object.freeze(["pk"]) } });
    // 공용 가짜 저장소에는 Scan이 없다. 백링크 점검이 쓰는 모양(model = Grant)만 여기서 답한다.
    class ScanCommand { constructor(input) { this.input = input; } }
    const send = async (cmd) => (cmd instanceof ScanCommand
      ? { Items: ddb.dump().filter((r) => r.table === cmd.input.TableName && r.item.model === "Grant").map((r) => r.item) }
      : ddb.client.send(cmd));
    return { consents, tokens, commands: { ...fakeCommands, ScanCommand }, client: { ...ddb.client, send } };
  }
  if (!["127.0.0.1", "localhost"].includes(new URL(LOCAL).hostname)) throw new Error("로컬 주소만 쓴다");
  const { DynamoDBClient, CreateTableCommand } = await import("@aws-sdk/client-dynamodb");
  const lib = await import("@aws-sdk/lib-dynamodb");
  const raw = new DynamoDBClient({ endpoint: LOCAL, region: "local", maxAttempts: 1, credentials: { accessKeyId: "local", secretAccessKey: "local" } });
  for (const TableName of [consents, tokens]) {
    await raw.send(new CreateTableCommand({ TableName, BillingMode: "PAY_PER_REQUEST", KeySchema: [{ AttributeName: "pk", KeyType: "HASH" }], AttributeDefinitions: [{ AttributeName: "pk", AttributeType: "S" }] }));
  }
  const doc = lib.DynamoDBDocumentClient.from(raw);
  return { consents, tokens, commands: lib, client: { config: { maxAttempts: 1 }, send: (c) => doc.send(c) } };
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
  const revokeGrant = async (id) => put(b.tokens, { ...(await get(b.tokens, `Grant#${id}`)), revoked: true });
  const enumerate = createBacklinkEnumerator({ client, commands, grantTable: b.tokens, consentTable: b.consents });
  const familyComplete = createFamilyCompletion({ enumerate, confirmRevoked });
  const store = createConsentStore({ client, commands, tableName: b.consents, now, nowMs, syncState: SYNCED, familyComplete, grantTable: b.tokens });
  const service = createDisconnectService({ consent: store, familyRevoke: createFamilyRevoke({ enumerate, revokeGrant, confirmRevoked }), store: { client, commands, tableName: b.tokens }, now });
  const step2 = createHandoffStep2({ client, commands, stateTable: b.tokens, consentTable: b.consents, familyComplete, clock: now, nowMs });
  const grants = createDynamoAdapterFactory({ client, commands, tableName: b.tokens, now, grantBacklink: createGrantBacklink({ client, commands, tableName: b.consents, now, syncState: SYNCED }) })("Grant");
  const tx = (n) => `tx-619-${n}-0000000000`;
  return Object.assign(w, {
    store,
    consent: () => get(b.consents, consentKey(ACC, CLI)),
    putConsent: (item) => put(b.consents, { pk: consentKey(ACC, CLI), ...item }),
    history: () => get(b.tokens, grantHistoryKey(ACC, CLI)),
    putHistory: (over) => put(b.tokens, { pk: grantHistoryKey(ACC, CLI), model: "GrantHistory", accountId: ACC, clientId: CLI, ...over }),
    dropHistory: () => b.client.send(new commands.DeleteCommand({ TableName: b.tokens, Key: { pk: grantHistoryKey(ACC, CLI) } })),
    dropConsent: () => b.client.send(new commands.DeleteCommand({ TableName: b.consents, Key: { pk: consentKey(ACC, CLI) } })),
    grant: (id) => get(b.tokens, `Grant#${id}`),
    putGrant: (id, consentedAt) => put(b.tokens, { pk: `Grant#${id}`, model: "Grant", accountId: ACC, clientId: CLI, consentedAt }),
    backlinkCheck: createBacklinkProof({ client, commands, grantTable: b.tokens, consentTable: b.consents }),
    enumerate: () => enumerate({ accountId: ACC, clientId: CLI }),
    disconnect: (disconnectKey = "k1") => service.consume({ accountId: ACC, clientId: CLI, disconnectKey }),
    /** 인가 시작. */
    begin: async (n) => {
      assert.equal((await store.markAuthorizationStart({ transactionId: tx(n), clientId: CLI, startedAt: w.t, expiresIn: 600 })).recorded, true);
      await put(b.tokens, { pk: `Interaction#u${n}`, scope: SCOPE });
    },
    /** 로그인·동의 핸드오프를 받아 동의를 기록한다. */
    finish: (n, consentedAt = w.t) => step2.commit({
      cookieUid: `u${n}`, interactionUid: `u${n}`, transactionId: tx(n), accountId: ACC, clientId: CLI, consentedAt,
      consentRef: `ref-${n}`, resource: RES, scope: SCOPE, now: w.t,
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
    await w.putHistory({ ttl: ttl - 1 });
    assert.deepEqual(await verdict(), ["FAIL", 1, undefined], "이력이 먼저 만료된다");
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
    assert.deepEqual(await w.history(), { pk: grantHistoryKey(ACC, CLI), model: "GrantHistory", accountId: ACC, clientId: CLI, ttl: first });
    const longer = await reissue(w, 2, 5000);
    assert.ok(longer > first);
    assert.equal((await w.history()).ttl, longer);
    const shorter = await reissue(w, 3, 100);
    assert.equal(typeof shorter, "number", "더 짧은 Grant도 발급된다");
    assert.equal((await w.grant("g3"))?.ttl, shorter, "Grant가 저장됐다");
    assert.ok(shorter < longer);
    assert.equal((await w.history()).ttl, longer, "줄지 않는다");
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
