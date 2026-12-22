// DynamoDB Local 실엔진 시험 (RPL-447 P4 증거 보강: 해제 마커 분기 h1–h3의 원자성·단조성).
// 같은 시나리오를 가짜 저장소(fake-dynamo)와 실제 엔진(DynamoDB Local)에서 돌려 결과를 비교한다.
//
// 증명 한계: DynamoDB Local은 AWS 분산 환경이 아니다. 이 시험은 단일 로컬 엔진에서 조건부 쓰기의 결과를 보일 뿐이며,
//   P4를 닫았다고 선언하지 않는다. 판정은 Owner가 한다.
// 실행: OAUTH_DDB_LOCAL_ENDPOINT=http://127.0.0.1:<포트> node --test test/oauth-ddb-local-atomicity.test.mjs
//   또는 test/support/run-ddb-local.mjs가 자기 포트로 DynamoDB Local을 띄우고 이 시험을 돌린다.
//   엔드포인트가 없으면 전체를 건너뛴다. 건너뛴 시험은 통과로 세지 않는다.
import assert from "node:assert/strict";
import { before, describe, test } from "node:test";
import * as ddb from "@aws-sdk/client-dynamodb";
import * as lib from "@aws-sdk/lib-dynamodb";
import { createFakeDynamo, commands as fakeCommands } from "./oauth/fake-dynamo.mjs";
import {
  CONSENT_RETENTION_SECONDS,
  CONSENT_DISCONNECT_SKEW_SECONDS,
  DISCONNECT_FLOOR_OFFSET_SECONDS,
  authTxKey,
  consentKey,
  createConsentStore,
  createGrantBacklink,
} from "../oauth/consent-store.mjs";
import { createBacklinkEnumerator } from "../oauth/backlink-proof.mjs";
import { createDisconnectService, createFamilyRevoke } from "../oauth/disconnect.mjs";
import { createDynamoAdapterFactory, pkFor } from "../oauth/dynamo-adapter.mjs";

const ENDPOINT = process.env.OAUTH_DDB_LOCAL_ENDPOINT ?? "";
const SKIP = ENDPOINT === "" ? "OAUTH_DDB_LOCAL_ENDPOINT가 없어 DynamoDB Local 시험을 건너뛴다 (통과로 세지 않음)" : false;
const TABLE = "ddb-local-consent";
const T0 = 1_800_000_000;
const FLOOR = (d) => d + DISCONNECT_FLOOR_OFFSET_SECONDS;
const MARKER = (d) => d + CONSENT_DISCONNECT_SKEW_SECONDS;

function assertLocalEndpoint(ep) {
  const u = new URL(ep);
  if (u.hostname !== "127.0.0.1" && u.hostname !== "localhost") throw new Error("DynamoDB Local 엔드포인트는 localhost만 허용한다");
}

// 실제 엔진 클라이언트. 자격은 로컬 가짜 값이며, 운영 클라이언트와 같은 maxAttempts 1 설정이다.
function realClient() {
  return lib.DynamoDBDocumentClient.from(new ddb.DynamoDBClient({
    region: "ap-northeast-2",
    endpoint: ENDPOINT,
    credentials: { accessKeyId: "local", secretAccessKey: "local" },
    maxAttempts: 1,
  }));
}

const realCommands = lib;
let counter = 0;
const uniq = (label) => `${label}-${process.pid}-${(counter += 1)}`;

// 저장소 종류와 무관한 시험 도구. client·commands 쌍만 바꾼다.
function storeFor(client, commands, now = () => T0) {
  return createConsentStore({ client, commands, tableName: TABLE, now, syncState: () => "synced", familyComplete: async () => true });
}
async function putRaw(client, commands, pk, item) {
  await client.send(new commands.PutCommand({ TableName: TABLE, Item: { pk, ...item } }));
}
async function readRaw(client, commands, pk) {
  return (await client.send(new commands.GetCommand({ TableName: TABLE, Key: { pk }, ConsistentRead: true })))?.Item;
}

before(async () => {
  if (SKIP) return;
  assertLocalEndpoint(ENDPOINT);
  const raw = new ddb.DynamoDBClient({ region: "ap-northeast-2", endpoint: ENDPOINT, credentials: { accessKeyId: "local", secretAccessKey: "local" }, maxAttempts: 1 });
  for (const name of [TABLE, "ddb-local-token"]) {
    try {
      await raw.send(new ddb.CreateTableCommand({
        TableName: name,
        AttributeDefinitions: [{ AttributeName: "pk", AttributeType: "S" }],
        KeySchema: [{ AttributeName: "pk", KeyType: "HASH" }],
        BillingMode: "PAY_PER_REQUEST",
      }));
    } catch (err) {
      if (err?.name !== "ResourceInUseException") throw err;
    }
  }
});

// 분기 세 가지의 시작 상태. h1: ttl이 하한 이상, h2: ttl이 하한 미만, h3: ttl 없음(묘비 분기).
const BRANCHES = {
  h1: (d) => ({ consentedAt: T0 - 1000, consentVersion: "v0", consentRef: "r0", ttl: FLOOR(d) + 500 }),
  h2: (d) => ({ consentedAt: T0 - 1000, consentVersion: "v0", consentRef: "r0", ttl: d + 100 }),
  h3: () => ({ consentedAt: T0 - 1000, consentVersion: "v0", consentRef: "r0" }),
};

describe("DynamoDB Local: 해제 마커 분기 h1–h3 (단일 조건부 쓰기, 단조성)", { skip: SKIP }, () => {
  for (const [branch, seed] of Object.entries(BRANCHES)) {
    test(`${branch}: 첫 해제는 한 번 쓰이고 마커·ttl이 계약대로 바뀌며, 같거나 옛 마커는 멱등이고 ttl은 줄지 않는다`, async () => {
      const client = realClient();
      const acc = uniq(`b-${branch}`);
      const pk = consentKey(acc, "cli");
      const d = T0;
      await putRaw(client, realCommands, pk, seed(d));
      const before0 = await readRaw(client, realCommands, pk);
      const store = storeFor(client, realCommands);

      const first = await store.disconnect({ accountId: acc, clientId: "cli", disconnectedAt: d, disconnectId: "dis-1" });
      assert.equal(first.markerWritten, true, JSON.stringify(first));
      const after1 = await readRaw(client, realCommands, pk);
      assert.equal(after1.disconnectedAt, MARKER(d));
      assert.equal(after1.disconnectId, "dis-1");
      const expectTtl = branch === "h1" ? before0.ttl : branch === "h2" ? FLOOR(d) : d + CONSENT_RETENTION_SECONDS;
      assert.equal(after1.ttl, expectTtl, `${branch} ttl`);

      const same = await store.disconnect({ accountId: acc, clientId: "cli", disconnectedAt: d, disconnectId: "dis-2" });
      assert.equal(same.markerOk, true);
      assert.equal(same.markerWritten, false, "같은 마커는 멱등이어야 한다");
      const older = await store.disconnect({ accountId: acc, clientId: "cli", disconnectedAt: d - 1, disconnectId: "dis-3" });
      assert.equal(older.markerWritten, false, "옛 마커는 쓰이지 않아야 한다");
      const afterIdem = await readRaw(client, realCommands, pk);
      assert.deepEqual([afterIdem.disconnectedAt, afterIdem.ttl, afterIdem.disconnectId], [after1.disconnectedAt, after1.ttl, after1.disconnectId]);

      const newer = await store.disconnect({ accountId: acc, clientId: "cli", disconnectedAt: d + 30, disconnectId: "dis-4" });
      assert.equal(newer.markerWritten, true);
      const after2 = await readRaw(client, realCommands, pk);
      assert.equal(after2.disconnectedAt, MARKER(d + 30), "마커는 늘어나야 한다");
      assert.ok(after2.ttl >= after1.ttl, "ttl은 줄지 않아야 한다");
    });
  }
});

describe("DynamoDB Local: 해제끼리 동시 실행", { skip: SKIP }, () => {
  test("8개 해제를 동시에 보내도 최종 마커는 가장 큰 해제 시각이고 ttl은 max(기존, 하한)이다 (20회 반복)", async () => {
    let unsettled = 0;
    let wrote = 0;
    const ROUNDS = 20;
    for (let round = 0; round < ROUNDS; round += 1) {
      const client = realClient();
      const acc = uniq("cc");
      const pk = consentKey(acc, "cli");
      await putRaw(client, realCommands, pk, BRANCHES.h2(T0));
      const offsets = [0, 3, 1, 7, 5, 2, 6, 4];
      const results = await Promise.all(offsets.map((o, i) => storeFor(client, realCommands).disconnect({
        accountId: acc, clientId: "cli", disconnectedAt: T0 + o, disconnectId: `dis-${i}`,
      }).catch((e) => ({ thrown: e?.name }))));
      const okResults = results.filter((r) => r && r.markerOk === true);
      unsettled += results.filter((r) => r?.reason === "unsettled").length;
      wrote += results.filter((r) => r?.markerWritten === true).length;
      const final = await readRaw(client, realCommands, pk);
      const dmax = T0 + Math.max(...offsets);
      // 불변식 1: 성공한 모든 해제의 마커는 최종 마커 이하다(옛 마커가 최종을 이기지 못한다).
      for (const r of okResults) assert.ok(final.disconnectedAt >= MARKER(T0 + offsets[results.indexOf(r)]), "성공한 해제보다 옛 마커가 남았다");
      // 불변식 2: 최종 마커는 가능한 최대 마커 이하다.
      assert.ok(final.disconnectedAt <= MARKER(dmax), "최종 마커가 가능한 최대를 넘었다");
      // 불변식 3: 가장 큰 해제가 성공했으면 최종 마커와 ttl은 정확히 그 해제의 결과다.
      const maxIdx = offsets.indexOf(Math.max(...offsets));
      if (results[maxIdx]?.markerOk === true) {
        assert.equal(final.disconnectedAt, MARKER(dmax), "가장 큰 해제가 성공했는데 최종 마커가 다르다");
        assert.equal(final.ttl, Math.max(BRANCHES.h2(T0).ttl, FLOOR(dmax)), "ttl이 max(기존, 하한)이 아니다");
      }
    }
    console.log(`[ddb-local] 해제 동시 실행: ${ROUNDS}회 반복, 쓰기 성공 ${wrote}건, unsettled(3회 재시도 후 거부) ${unsettled}건`);
  });
});

describe("DynamoDB Local: 해제와 재동의 동시 실행", { skip: SKIP }, () => {
  test("20회 반복: 재동의와 해제가 겹쳐도 기록된 재동의는 자기 값을 잃지 않고, 해제 마커와 모순되지 않는다", async () => {
    const ROUNDS = 20;
    let recordOk = 0;
    for (let i = 0; i < ROUNDS; i += 1) {
      const client = realClient();
      const acc = uniq("rc");
      const pk = consentKey(acc, "cli");
      const consentedAt = T0 + 5;
      const ref = `ref-${i}`;
      const [rec, dis] = await Promise.all([
        storeFor(client, realCommands).record({ accountId: acc, clientId: "cli", resource: "https://m.example.invalid/mcp", consentedAt, consentRef: ref, transactionId: `tx-${i}` }).catch((e) => ({ thrown: e?.name })),
        storeFor(client, realCommands).disconnect({ accountId: acc, clientId: "cli", disconnectedAt: T0, disconnectId: `d-${i}` }).catch((e) => ({ thrown: e?.name })),
      ]);
      const item = await readRaw(client, realCommands, pk);
      if (rec?.written === true) {
        recordOk += 1;
        assert.equal(item?.consentRef, ref, "기록됐다고 한 재동의가 저장되지 않았다");
        assert.equal(item?.consentedAt, consentedAt);
      }
      if (dis?.markerOk === true) {
        assert.equal(item?.disconnectedAt, MARKER(T0), "해제가 성공했는데 마커가 없다");
      }
    }
    console.log(`[ddb-local] 재동의·해제 동시 실행: ${ROUNDS}회 반복, 재동의 기록 성공 ${recordOk}건`);
  });
});

describe("가짜 저장소와 실제 엔진의 같은 시나리오 결과 비교", { skip: SKIP }, () => {
  test("같은 순차 시나리오(h2 시작, 해제 d+5 → d → d+2)의 관찰 결과가 두 저장소에서 같다", async () => {
    const scenario = async (client, commands, acc) => {
      const pk = consentKey(acc, "cli");
      await putRaw(client, commands, pk, BRANCHES.h2(T0));
      const store = storeFor(client, commands);
      const out = [];
      for (const [o, id] of [[5, "s-a"], [0, "s-b"], [2, "s-c"]]) {
        const r = await store.disconnect({ accountId: acc, clientId: "cli", disconnectedAt: T0 + o, disconnectId: id });
        out.push([r.markerOk, r.markerWritten]);
      }
      const item = await readRaw(client, commands, pk);
      return { out, disconnectedAt: item.disconnectedAt, ttl: item.ttl, disconnectId: item.disconnectId };
    };
    const fake = createFakeDynamo({ schemas: { [TABLE]: ["pk"] } });
    const fakeResult = await scenario(fake.client, fakeCommands, "acc-cmp");
    // 실제 엔진 테이블은 여러 실행이 공유하므로 계정 값만 실행마다 바꾼다. 비교는 관찰 값만 본다.
    const realResult = await scenario(realClient(), realCommands, uniq("acc-cmp"));
    assert.deepEqual({ out: realResult.out, disconnectedAt: realResult.disconnectedAt, ttl: realResult.ttl, disconnectId: realResult.disconnectId },
      { out: fakeResult.out, disconnectedAt: fakeResult.disconnectedAt, ttl: fakeResult.ttl, disconnectId: fakeResult.disconnectId });
  });
});

// 해제와 Grant 발급 동시 실행 시험 (제품 경로: createGrantBacklink, createDisconnectService, createFamilyRevoke, createBacklinkEnumerator).
const TOK = "ddb-local-token";
const RES = "https://m.example.invalid/mcp";
const GRANT_PK = (gid) => pkFor("Grant", gid);
const grantPut = (acc, gid, consentedAt) => ({ Put: {
  TableName: TOK,
  Item: { pk: GRANT_PK(gid), model: "Grant", grantId: gid, accountId: acc, clientId: "cli", consentedAt },
  ConditionExpression: "attribute_not_exists(#pk)",
  ExpressionAttributeNames: { "#pk": "pk" },
} });
const readTok = async (client, pk) => (await client.send(new lib.GetCommand({ TableName: TOK, Key: { pk }, ConsistentRead: true })))?.Item;

// 동의 기록 + 인가 트랜잭션을 만들고, 발급에 쓸 고정 값(expected)을 돌려준다. 값은 기록에서 읽는다.
async function setupIssuance(client, acc) {
  await storeFor(client, realCommands).record({ accountId: acc, clientId: "cli", resource: RES, consentedAt: T0 - 5, consentRef: `ref-${acc}`, transactionId: `rec-${acc}` });
  const cons = await readRaw(client, realCommands, consentKey(acc, "cli"));
  const tx = `tx-${acc}`;
  await client.send(new lib.PutCommand({ TableName: TABLE, Item: {
    pk: authTxKey(tx), issuedAt: T0 - 100, expiresAt: T0 + 10_000,
    boundRef: cons.consentRef, boundAt: cons.consentedAt, boundVersion: cons.consentVersion,
  } }));
  return { expected: { consentRef: cons.consentRef, consentedAt: cons.consentedAt, version: cons.consentVersion, transactionId: tx } };
}

// 제품 발급 경로. 성공은 백링크와 Grant가 한 트랜잭션으로 쓰였다는 뜻이다.
async function issue(client, acc, gid, expected) {
  try {
    await createGrantBacklink({ client, commands: realCommands, tableName: TABLE, now: () => T0, syncState: () => "synced" })({
      accountId: acc, clientId: "cli", grantId: gid, expected, extraItems: [grantPut(acc, gid, expected.consentedAt)],
    });
    return { ok: true };
  } catch (err) {
    return { ok: false, reason: err?.code ?? err?.message ?? String(err) };
  }
}

// 제품 해제 경로: 매핑 → 마커 → 열거 → 폐기 → 완료 표시 (createDisconnectService.consume 그대로).
function disconnectService(client) {
  const adapter = createDynamoAdapterFactory({ client, commands: realCommands, tableName: TOK, now: () => T0 })("Grant");
  const familyRevoke = createFamilyRevoke({
    enumerate: createBacklinkEnumerator({ client, commands: realCommands, grantTable: TOK, consentTable: TABLE }),
    revokeGrant: (gid, scope) => adapter.revokeGrantRecord(gid, scope),
    confirmRevoked: async (gid) => { const o = await readTok(client, GRANT_PK(gid)); return o === undefined || o.revoked === true; },
  });
  return createDisconnectService({
    consent: storeFor(client, realCommands),
    familyRevoke,
    store: { client, commands: realCommands, tableName: TABLE },
    now: () => T0,
    newId: () => `id-${uniq("dis")}`,
  });
}

async function consumeSafe(client, acc, key) {
  try {
    return await disconnectService(client).consume({ accountId: acc, clientId: "cli", disconnectKey: key });
  } catch (err) {
    return { status: "threw", detail: err?.name ?? String(err) };
  }
}

describe("DynamoDB Local: 해제와 Grant 발급 (제품 경로)", { skip: SKIP }, () => {
  test("결정적 순서 A (해제 먼저): 해제 뒤 발급은 거부되고 Grant가 남지 않는다", async () => {
    const client = realClient();
    const acc = uniq("ordA");
    const { expected } = await setupIssuance(client, acc);
    const disc = await consumeSafe(client, acc, `k-${acc}`);
    assert.equal(disc.status, "completed", JSON.stringify(disc));
    const iss = await issue(client, acc, "g-ordA", expected);
    assert.equal(iss.ok, false, "해제 뒤 발급이 성공했다");
    assert.equal(await readTok(client, GRANT_PK("g-ordA")), undefined, "해제 뒤 Grant가 남았다");
  });

  test("결정적 순서 B (발급 먼저): 발급 뒤 해제는 그 Grant를 폐기하고 완료된다", async () => {
    const client = realClient();
    const acc = uniq("ordB");
    const { expected } = await setupIssuance(client, acc);
    const iss = await issue(client, acc, "g-ordB", expected);
    assert.equal(iss.ok, true, JSON.stringify(iss));
    const disc = await consumeSafe(client, acc, `k-${acc}`);
    assert.equal(disc.status, "completed", JSON.stringify(disc));
    const g = await readTok(client, GRANT_PK("g-ordB"));
    assert.equal(g?.revoked, true, "발급 뒤 해제가 Grant를 폐기하지 않았다");
  });

  test("동시 실행 24회: 허용된 최종 상태만 나오고 해제 뒤 살아 있는 Grant가 남지 않는다 (승패 수를 출력한다)", async () => {
    const ROUNDS = 24;
    const win = { issuance: 0, disconnect: 0 };
    const fails = { finalState: 0, notCompleted: 0, threw: 0 };
    for (let i = 0; i < ROUNDS; i += 1) {
      const client = realClient();
      const acc = uniq("race");
      const gid = `g-race-${i}`;
      const { expected } = await setupIssuance(client, acc);
      const [iss, disc] = await Promise.all([
        issue(client, acc, gid, expected),
        consumeSafe(client, acc, `k-${acc}`),
      ]);
      if (disc.status === "threw") fails.threw += 1;
      if (disc.status !== "completed") fails.notCompleted += 1;
      // 허용 최종 상태: 발급 성공 = Grant가 있고 해제 뒤 폐기됨. 발급 거부 = Grant도 백링크도 없음.
      const grant = await readTok(client, GRANT_PK(gid));
      const consent = await readRaw(client, realCommands, consentKey(acc, "cli"));
      const linked = (consent?.grantIds ?? new Set()).has?.(gid) === true;
      const allowed = iss.ok
        ? (grant !== undefined && grant.revoked === true && consent?.disconnectedAt !== undefined)
        : (grant === undefined && linked === false && consent?.disconnectedAt !== undefined);
      if (!allowed) fails.finalState += 1;
      if (iss.ok) win.issuance += 1; else win.disconnect += 1;
      assert.equal(disc.status, "completed", `회차 ${i}: 해제가 완료되지 않았다 ${JSON.stringify(disc)}`);
      assert.equal(allowed, true, `회차 ${i}: 허용되지 않은 최종 상태 (발급 ${iss.ok}, Grant ${JSON.stringify(grant)})`);
    }
    console.log(`[ddb-local] 해제·발급 동시 실행 ${ROUNDS}회: 발급 승 ${win.issuance}, 해제 승 ${win.disconnect}, 허용 밖 상태 ${fails.finalState}, 해제 미완료 ${fails.notCompleted}, 던짐 ${fails.threw}`);
    assert.equal(fails.finalState + fails.notCompleted + fails.threw, 0);
  });
});

describe("DynamoDB Local: 재시도 소진(unsettled) 경로 강제 충돌", { skip: SKIP }, () => {
  test("해제의 조건부 쓰기가 3회 연속 충돌하면 unsettled로 끝나고 마커를 남기지 않는다(fail-closed)", async () => {
    const real = realClient();
    const acc = uniq("unset");
    const pk = consentKey(acc, "cli");
    const d = T0;
    const SMALL = d + 100; // ttl이 하한 미만 → h2
    const BIG = FLOOR(d) + 500; // ttl이 하한 이상 → h1
    await putRaw(real, realCommands, pk, { consentedAt: T0 - 1000, consentVersion: "v0", consentRef: "r0", ttl: SMALL });
    let flips = 0;
    // 쓰기 직전에 ttl을 반대 분기로 옮겨, 방금 읽은 분기의 조건이 항상 어긋나게 한다.
    const hooked = {
      config: real.config,
      send: async (cmd) => {
        const items = cmd instanceof lib.TransactWriteCommand ? cmd.input.TransactItems : [];
        const isMarker = items.some((t) => t.Update?.Key?.pk === pk && Object.values(t.Update?.ExpressionAttributeNames ?? {}).includes("disconnectedAt"));
        if (isMarker) {
          flips += 1;
          const cur = await readRaw(real, realCommands, pk);
          const other = (cur?.ttl ?? 0) >= FLOOR(d) ? SMALL : BIG;
          await real.send(new lib.UpdateCommand({ TableName: TABLE, Key: { pk }, UpdateExpression: "SET #t = :t", ExpressionAttributeNames: { "#t": "ttl" }, ExpressionAttributeValues: { ":t": other } }));
        }
        return real.send(cmd);
      },
    };
    const r = await storeFor(hooked, realCommands).disconnect({ accountId: acc, clientId: "cli", disconnectedAt: d, disconnectId: "d-unset" });
    assert.equal(r.markerOk, false, JSON.stringify(r));
    assert.equal(r.reason, "unsettled");
    assert.equal(flips, 3, "재시도는 정확히 3회여야 한다");
    const item = await readRaw(real, realCommands, pk);
    assert.equal(item.disconnectedAt, undefined, "막힌 해제가 마커를 남겼다");
  });
});
