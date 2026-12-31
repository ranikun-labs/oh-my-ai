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
  createGrantSeal,
} from "../oauth/consent-store.mjs";
import { createBacklinkEnumerator, createLostConsentGrantLister } from "../oauth/backlink-proof.mjs";
import { createDisconnectService, createFamilyRevoke } from "../oauth/disconnect.mjs";
import { createDynamoAdapterFactory, grantConsentScope, pkFor } from "../oauth/dynamo-adapter.mjs";
import { ACCOUNT_ACTIVE, DEV_AI_GRANTED } from "../oauth/account-policy.mjs";
import { errors } from "oidc-provider";

const ENDPOINT = process.env.OAUTH_DDB_LOCAL_ENDPOINT ?? "";
const SKIP = ENDPOINT === "" ? "OAUTH_DDB_LOCAL_ENDPOINT가 없어 DynamoDB Local 시험을 건너뛴다 (통과로 세지 않음)" : false;
const TABLE = "ddb-local-consent";
const ACCT = "ddb-local-account-status"; // 계정 상태 테이블(키 accountId). 운영 accountStatusTable과 같은 역할이다.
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
// grantTable은 운영 조립(assemble.mjs)과 같이 토큰 테이블을 넘긴다. 발급 이력 확인 분기를 운영과 같게 한다.
function storeFor(client, commands, now = () => T0, grantTable = "ddb-local-token") {
  return createConsentStore({ client, commands, tableName: TABLE, now, syncState: () => "synced", familyComplete: async () => true, grantTable });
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
  // 운영과 같은 색인을 만든다. 토큰 테이블: grantId-index(HASH grantId, KEYS_ONLY, 정리 조회)와
  // revoke-retry-index(sparse: HASH retryPending, RANGE nextAt, KEYS_ONLY). 동의·계정 상태 테이블은 색인을 쓰지 않는다(제품 코드 검색 근거).
  const tokenIndexes = [
    { IndexName: "grantId-index", KeySchema: [{ AttributeName: "grantId", KeyType: "HASH" }], Projection: { ProjectionType: "KEYS_ONLY" } },
    { IndexName: "revoke-retry-index", KeySchema: [{ AttributeName: "retryPending", KeyType: "HASH" }, { AttributeName: "nextAt", KeyType: "RANGE" }], Projection: { ProjectionType: "KEYS_ONLY" } },
  ];
  const tables = [
    { name: TABLE, attrs: [{ AttributeName: "pk", AttributeType: "S" }], key: "pk" },
    { name: "ddb-local-token", attrs: [{ AttributeName: "pk", AttributeType: "S" }, { AttributeName: "grantId", AttributeType: "S" }, { AttributeName: "retryPending", AttributeType: "S" }, { AttributeName: "nextAt", AttributeType: "N" }], key: "pk", gsis: tokenIndexes },
    { name: ACCT, attrs: [{ AttributeName: "accountId", AttributeType: "S" }], key: "accountId" },
  ];
  for (const t of tables) {
    try {
      await raw.send(new ddb.CreateTableCommand({
        TableName: t.name,
        AttributeDefinitions: t.attrs,
        KeySchema: [{ AttributeName: t.key, KeyType: "HASH" }],
        ...(t.gsis ? { GlobalSecondaryIndexes: t.gsis } : {}),
        BillingMode: "PAY_PER_REQUEST",
      }));
    } catch (err) {
      if (err?.name !== "ResourceInUseException") throw err;
    }
  }
});

// 엔진 없이도 도는 시험. 주소만 판정하고 접속하지 않는다.
test("엔드포인트 안전장치: localhost와 127.0.0.1만 허용하고, 실제 AWS와 비슷하게 꾸민 주소는 거부한다", () => {
  for (const ok of ["http://localhost:8000", "http://127.0.0.1:8000", "http://LOCALHOST:8000"]) {
    assert.doesNotThrow(() => assertLocalEndpoint(ok), ok);
  }
  for (const bad of [
    "https://dynamodb.ap-northeast-2.amazonaws.com",
    "http://localhost.example.com:8000",
    "http://127.0.0.1.example.com:8000",
    "http://notlocalhost:8000",
    "http://localhost@example.com:8000",
    "http://localhost:8000@example.com",
    "http://example.com/?host=localhost#127.0.0.1",
    "http://0.0.0.0:8000",
  ]) {
    assert.throws(() => assertLocalEndpoint(bad), /localhost만 허용한다/, bad);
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
  const OFFSETS = [0, 3, 1, 7, 5, 2, 6, 4];
  const MAX_IDX = OFFSETS.indexOf(Math.max(...OFFSETS));
  const DMAX = T0 + Math.max(...OFFSETS);
  const STARTS = { h1: BRANCHES.h1, h2: BRANCHES.h2, none: null };
  for (const [start, seedFn] of Object.entries(STARTS)) {
    test(`시작 ${start}: 8개 해제를 동시에 보내면 마커는 가장 큰 해제이고 ttl은 계약대로다 (20회 반복)`, async () => {
      const ROUNDS = 20;
      let unsettled = 0; let wrote = 0; let maxOk = 0;
      for (let round = 0; round < ROUNDS; round += 1) {
        const client = realClient();
        const acc = uniq(`cc-${start}`);
        const pk = consentKey(acc, "cli");
        const seed = seedFn ? seedFn(T0) : undefined;
        if (seed) await putRaw(client, realCommands, pk, seed);
        const results = await Promise.all(OFFSETS.map((o, i) => storeFor(client, realCommands).disconnect({
          accountId: acc, clientId: "cli", disconnectedAt: T0 + o, disconnectId: `dis-${i}`,
        }).catch((e) => ({ thrown: e?.name ?? String(e) }))));
        assert.equal(results.filter((r) => r.thrown).length, 0, "해제가 예외로 끝났다");
        unsettled += results.filter((r) => r.reason === "unsettled").length;
        wrote += results.filter((r) => r.markerWritten === true).length;
        const final = await readRaw(client, realCommands, pk);
        // 최소 성공: 여덟 해제 중 하나라도 성공하면 마커가 남는다. 전부 unsettled면 마커가 없고 이 단언이 실패한다.
        assert.notEqual(final?.disconnectedAt, undefined, `회차 ${round}: 마커가 남지 않았다`);
        // 불변식 1: 성공한 해제의 마커는 최종 마커 이하다.
        results.forEach((r, i) => {
          if (r.markerOk === true) assert.ok(final.disconnectedAt >= MARKER(T0 + OFFSETS[i]), `회차 ${round}: 성공한 해제보다 옛 마커가 남았다`);
        });
        // 불변식 2: 최종 마커는 가능한 최대 마커 이하다.
        assert.ok(final.disconnectedAt <= MARKER(DMAX), `회차 ${round}: 최종 마커가 최대를 넘었다`);
        // 불변식 3: 가장 큰 해제가 성공했으면 최종 마커는 정확히 그 값이다. 실패(unsettled)는 fail-closed로 허용한다.
        if (results[MAX_IDX].markerOk === true) {
          maxOk += 1;
          assert.equal(final.disconnectedAt, MARKER(DMAX), `회차 ${round}: 가장 큰 해제가 성공했는데 마커가 다르다`);
        } else {
          assert.equal(results[MAX_IDX].reason, "unsettled", `회차 ${round}: 가장 큰 해제가 unsettled가 아닌 이유로 실패했다`);
        }
        // ttl 계약: h1은 기존 ttl을 그대로 두고, h2는 max(기존, 하한), 묘비(none)는 첫 쓰기의 해제 시각 + 보관 기간이다.
        if (start === "h1") assert.equal(final.ttl, seed.ttl, `회차 ${round}: h1 ttl이 바뀌었다`);
        if (start === "h2" && results[MAX_IDX].markerOk === true) assert.equal(final.ttl, Math.max(seed.ttl, FLOOR(DMAX)), `회차 ${round}: h2 ttl이 max(기존, 하한)이 아니다`);
        if (start === "none") {
          assert.equal(final.backlinkTracked, false, `회차 ${round}: 묘비 표식이 틀렸다`);
          assert.equal(final.consentedAt, undefined, `회차 ${round}: 묘비에 consentedAt이 생겼다`);
          assert.ok(OFFSETS.map((o) => T0 + o + CONSENT_RETENTION_SECONDS).includes(final.ttl), `회차 ${round}: 묘비 ttl이 어떤 해제 시각 + 보관 기간도 아니다`);
        }
      }
      console.log(`[ddb-local] 해제 동시 실행(시작 ${start}) ${ROUNDS}회: 최대 해제 성공 ${maxOk}회, 쓰기 성공 ${wrote}건, unsettled ${unsettled}건`);
    });
  }

  test("옛 해제가 읽은 뒤 새 마커가 생기면 옛 마커로 되돌리지 않는다 (쓰기 직전 주입, 결정적)", async () => {
    const client = realClient();
    const acc = uniq("stale");
    const pk = consentKey(acc, "cli");
    await putRaw(client, realCommands, pk, BRANCHES.h2(T0));
    let injected = false;
    const hooked = {
      config: client.config,
      send: async (cmd) => {
        const items = cmd instanceof lib.TransactWriteCommand ? cmd.input.TransactItems : [];
        const isMarker = items.some((t) => t.Update?.Key?.pk === pk && Object.values(t.Update?.ExpressionAttributeNames ?? {}).includes("disconnectedAt"));
        if (isMarker && !injected) {
          injected = true;
          await client.send(new lib.UpdateCommand({ TableName: TABLE, Key: { pk }, UpdateExpression: "SET #dc = :d", ExpressionAttributeNames: { "#dc": "disconnectedAt" }, ExpressionAttributeValues: { ":d": MARKER(T0 + 30) } }));
        }
        return client.send(cmd);
      },
    };
    const old = await storeFor(hooked, realCommands).disconnect({ accountId: acc, clientId: "cli", disconnectedAt: T0, disconnectId: "old" });
    assert.equal(injected, true, "전제: 주입 지점에 도달했다");
    assert.equal(old.markerOk, true, JSON.stringify(old));
    assert.equal(old.markerWritten, false, "옛 마커가 새 마커를 덮어썼다");
    const final = await readRaw(client, realCommands, pk);
    assert.equal(final.disconnectedAt, MARKER(T0 + 30));
  });
});

describe("DynamoDB Local: 해제와 재동의 동시 실행", { skip: SKIP }, () => {
  // 순서 강제 A(해제 먼저, 재동의 뒤): 재동의 성공 경로가 반드시 실행된다.
  test("순서 강제 A (해제 먼저): 해제 뒤 새 재동의는 기록되고 자기 값을 유지한다", async () => {
    const client = realClient();
    const acc = uniq("rcA");
    const pk = consentKey(acc, "cli");
    const dis = await storeFor(client, realCommands).disconnect({ accountId: acc, clientId: "cli", disconnectedAt: T0, disconnectId: "d-rcA" });
    assert.equal(dis.markerOk, true, JSON.stringify(dis));
    const rec = await storeFor(client, realCommands).record({ accountId: acc, clientId: "cli", resource: RES, consentedAt: T0 + 20, consentRef: "ref-rcA", transactionId: "tx-rcA" });
    assert.equal(rec.written, true, `해제 뒤 새 재동의가 기록되지 않았다: ${JSON.stringify(rec)}`);
    const item = await readRaw(client, realCommands, pk);
    assert.equal(item.consentRef, "ref-rcA", "재동의 값을 잃었다");
    assert.equal(item.consentedAt, T0 + 20);
    assert.equal(item.disconnectedAt, MARKER(T0), "재동의가 해제 마커를 지웠다");
  });

  // 순서 강제 B(재동의 먼저, 해제 뒤): 기록된 재동의가 해제 뒤에도 남고 마커는 재동의보다 이르다.
  test("순서 강제 B (재동의 먼저): 재동의가 기록되고, 뒤의 해제가 그 재동의 값을 지우지 않는다", async () => {
    const client = realClient();
    const acc = uniq("rcB");
    const pk = consentKey(acc, "cli");
    const rec = await storeFor(client, realCommands).record({ accountId: acc, clientId: "cli", resource: RES, consentedAt: T0 + 20, consentRef: "ref-rcB", transactionId: "tx-rcB" });
    assert.equal(rec.written, true, `재동의가 기록되지 않았다: ${JSON.stringify(rec)}`);
    const dis = await storeFor(client, realCommands).disconnect({ accountId: acc, clientId: "cli", disconnectedAt: T0, disconnectId: "d-rcB" });
    assert.equal(dis.markerOk, true, JSON.stringify(dis));
    const item = await readRaw(client, realCommands, pk);
    assert.equal(item.consentRef, "ref-rcB", "해제가 재동의 값을 지웠다");
    assert.equal(item.consentedAt, T0 + 20);
    assert.equal(item.disconnectedAt, MARKER(T0));
    assert.ok(item.disconnectedAt < item.consentedAt, "마커가 재동의보다 이르지 않다");
  });

  // 동시 실행: 승패와 무관하게 불변식만 단언한다. 재동의 기록 횟수는 기록만 한다.
  test("동시 실행 20회: 기록된 재동의는 자기 값을 잃지 않고, 해제가 성공하면 마커가 맞다 (재동의 횟수는 기록만)", async () => {
    const ROUNDS = 20;
    let recordOk = 0;
    for (let i = 0; i < ROUNDS; i += 1) {
      const client = realClient();
      const acc = uniq("rc");
      const pk = consentKey(acc, "cli");
      const consentedAt = T0 + 20;
      const ref = `ref-${i}`;
      const [rec, dis] = await Promise.all([
        storeFor(client, realCommands).record({ accountId: acc, clientId: "cli", resource: RES, consentedAt, consentRef: ref, transactionId: `tx-${i}` }).catch((e) => ({ thrown: e?.name })),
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
    assert.ok(recordOk > 0, `재동의 기록이 한 건도 성공하지 않았다(${ROUNDS}회)`);
    console.log(`[ddb-local] 재동의·해제 동시 실행: ${ROUNDS}회, 재동의 기록 성공 ${recordOk}건`);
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

// 해제와 Grant 발급 동시 실행 시험 (제품 경로: 발급은 createDynamoAdapterFactory의 Grant upsert, 해제는 createDisconnectService.consume).
const TOK = "ddb-local-token";
const RES = "https://m.example.invalid/mcp";
const GRANT_PK = (gid) => pkFor("Grant", gid);
const grantExpiresIn = 8 * 60 * 60;
const readTok = async (client, pk, commands = realCommands) => (await client.send(new commands.GetCommand({ TableName: TOK, Key: { pk }, ConsistentRead: true })))?.Item;

// 동의 기록 + 인가 트랜잭션 + 활성 계정 행을 만들고, 발급에 쓸 고정 값(expected)을 돌려준다. 값은 기록에서 읽는다.
async function setupIssuance(client, acc, commands = realCommands) {
  await createConsentStore({ client, commands, tableName: TABLE, now: () => T0, syncState: () => "synced", familyComplete: async () => true, grantTable: TOK })
    .record({ accountId: acc, clientId: "cli", resource: RES, consentedAt: T0 - 5, consentRef: `ref-${acc}`, transactionId: `rec-${acc}` });
  const cons = (await client.send(new commands.GetCommand({ TableName: TABLE, Key: { pk: consentKey(acc, "cli") }, ConsistentRead: true })))?.Item;
  const tx = `tx-${acc}`;
  await client.send(new commands.PutCommand({ TableName: TABLE, Item: {
    pk: authTxKey(tx), issuedAt: T0 - 100, expiresAt: T0 + 10_000,
    boundRef: cons.consentRef, boundAt: cons.consentedAt, boundVersion: cons.consentVersion,
  } }));
  await client.send(new commands.PutCommand({ TableName: ACCT, Item: { accountId: acc, accountStatus: ACCOUNT_ACTIVE, devAiAccess: DEV_AI_GRANTED } }));
  return { expected: { consentRef: cons.consentRef, consentedAt: cons.consentedAt, version: cons.consentVersion, transactionId: tx } };
}

// 엔진 응답을 기록하는 감시 래퍼. 요청이 실제로 DB에 갔는지, 어느 조건이 실패했는지 확인하는 데 쓴다.
function spyOn(client, log) {
  return { config: client.config, send: async (cmd) => {
    const name = cmd?.constructor?.name ?? "?";
    const index = cmd?.input?.IndexName;
    try {
      const out = await client.send(cmd);
      log.push({ name, index, ok: true });
      return out;
    } catch (err) {
      log.push({ name, index, ok: false, errName: err?.name, reasons: (err?.CancellationReasons ?? []).map((r) => r?.Code) });
      throw err;
    }
  } };
}

// 발급 거부 분류. 이 분류만 "거부"로 센다. 그 밖의 발급 거부는 시험 실패로 드러난다.
// 해제 승으로 세는 것은 두 가지뿐이다: 동의 마커 조건 실패(CONSENT_MARKER_REJECTED), 봉인 폐기(SEAL_REVOKED).
const CONSENT_REJECT = /동의 기록 또는 인가 트랜잭션이 유효하지 않아/;
const SEAL_DETAIL = "연결 해제로 폐기된 grant다";
const GRANT_OTHER_DETAILS = new Set(["폐기되었거나 다른 동의로 기록된 grant다", "다른 동의로 기존 grant를 다시 쓸 수 없다"]);
function classifyRejection(err) {
  if (err?.code === "ACCOUNT_STATUS_REJECTED" || err?.code === "GRANT_PUT_REJECTED") return err.code;
  if (CONSENT_REJECT.test(String(err?.message ?? ""))) return "CONSENT_OR_AUTHTX";
  if (err instanceof errors.InvalidGrant) {
    const detail = String(err.error_detail ?? "");
    if (detail === SEAL_DETAIL) return "SEAL_REVOKED";
    if (GRANT_OTHER_DETAILS.has(detail)) return "GRANT_OTHER";
  }
  return null;
}

// 발급(제품 경로와 같은 인자): 백링크 + Grant 쓰기 + 발급 이력을 한 트랜잭션으로 쓰고, 봉인을 확인한다.
// 반환: {ok, reason, log}. 거부 이유는 실제 분류 값이다. 분류되지 않은 예외는 던진다.
async function issue(client, acc, gid, expected, commands = realCommands, beforeSeal = null) {
  const log = [];
  const spy = spyOn(client, log);
  const backlink = createGrantBacklink({ client: spy, commands, tableName: TABLE, accountStatusTable: ACCT, now: () => T0, syncState: () => "synced" });
  const sealRead = createGrantSeal({ client: spy, commands, tableName: TABLE });
  // beforeSeal: 쓰기 뒤 봉인 확인 직전에 끼어드는 훅(시험 전용). 해제 마커가 찍히는 순서를 강제할 때만 쓴다.
  const seal = beforeSeal ? async (args) => { await beforeSeal(); return sealRead(args); } : sealRead;
  const adapter = createDynamoAdapterFactory({ client: spy, commands, tableName: TOK, now: () => T0, grantBacklink: backlink, grantSeal: seal })("Grant");
  try {
    await grantConsentScope.run({ ...expected }, () => adapter.upsert(gid, { grantId: gid, accountId: acc, clientId: "cli" }, grantExpiresIn));
    return { ok: true, reason: null, log };
  } catch (err) {
    const category = classifyRejection(err);
    if (category === null) throw err;
    const tx = lastTx(log);
    let reason = category;
    // 동의·인가 트랜잭션 거부는 DB 응답으로 가른다: 인가 트랜잭션(0번)은 통과, 동의 기록(1번)만 조건 실패면 마커 거부다.
    if (category === "CONSENT_OR_AUTHTX") {
      reason = tx?.ok === false && tx.reasons[0] === "None" && tx.reasons[1] === "ConditionalCheckFailed" ? "CONSENT_MARKER_REJECTED" : "CONSENT_OR_AUTHTX_OTHER";
    }
    // 봉인 폐기는 백링크 트랜잭션이 DB에서 성공한 뒤에만 나온다. 그렇지 않으면 다른 경로다.
    if (category === "SEAL_REVOKED" && tx?.ok !== true) reason = "SEAL_WITHOUT_BACKLINK";
    return { ok: false, reason, log };
  }
}

// 마지막 트랜잭션 응답 기록(성공 여부와 실패 시 항목별 CancellationReasons)을 돌려준다.
function lastTx(log) {
  const tx = [...log].reverse().find((e) => e.name === "TransactWriteCommand");
  return tx ?? null;
}

// 제품 해제 경로: 매핑 → 마커 → 열거 → 폐기 → 완료 표시 (createDisconnectService.consume 그대로, 운영과 같은 인자).
function disconnectService(client, commands = realCommands) {
  const adapter = createDynamoAdapterFactory({ client, commands, tableName: TOK, now: () => T0 })("Grant");
  const familyRevoke = createFamilyRevoke({
    enumerate: createBacklinkEnumerator({ client, commands, grantTable: TOK, consentTable: TABLE }),
    listLostGrants: createLostConsentGrantLister({ client, commands, grantTable: TOK, consentTable: TABLE }),
    revokeGrant: (gid, scope) => adapter.revokeGrantRecord(gid, scope),
    confirmRevoked: async (gid) => { const o = await readTok(client, GRANT_PK(gid), commands); return o === undefined || o.revoked === true; },
  });
  return createDisconnectService({
    consent: createConsentStore({ client, commands, tableName: TABLE, now: () => T0, syncState: () => "synced", familyComplete: async () => true, grantTable: TOK }),
    familyRevoke,
    store: { client, commands, tableName: TOK },
    now: () => T0,
    newId: () => `id-${uniq("dis")}`,
  });
}

async function consumeSafe(client, acc, key, commands = realCommands) {
  try {
    return await disconnectService(client, commands).consume({ accountId: acc, clientId: "cli", disconnectKey: key });
  } catch (err) {
    return { status: "threw", detail: err?.name ?? String(err) };
  }
}

describe("DynamoDB Local: 해제와 Grant 발급 (제품 경로)", { skip: SKIP }, () => {
  // 순서 강제 시험 두 개: 해제 먼저(A), 발급 먼저(B). 순차 실행이라 승패가 우연에 기대지 않는다.
  test("순서 강제 A (해제 먼저): 해제 뒤 발급은 동의 마커 조건으로 거부되고 Grant가 남지 않는다", async () => {
    const client = realClient();
    const acc = uniq("ordA");
    const { expected } = await setupIssuance(client, acc);
    const disc = await consumeSafe(client, acc, `k-${acc}`);
    assert.equal(disc.status, "completed", JSON.stringify(disc));
    const iss = await issue(client, acc, "g-ordA", expected);
    assert.equal(iss.ok, false, "해제 뒤 발급이 성공했다");
    assert.equal(iss.reason, "CONSENT_MARKER_REJECTED", `거부 이유가 마커 조건이 아니다: ${iss.reason}`);
    assert.equal(lastTx(iss.log)?.reasons?.[1], "ConditionalCheckFailed", "동의 기록(마커) 조건이 DB에서 실패하지 않았다");
    assert.equal(await readTok(client, GRANT_PK("g-ordA")), undefined, "해제 뒤 Grant가 남았다");
  });

  test("순서 강제 B (발급 먼저): 발급 뒤 해제는 그 Grant를 폐기하고 완료되며, 정리 조회(grantId-index)가 성공한다", async () => {
    const client = realClient();
    const acc = uniq("ordB");
    const { expected } = await setupIssuance(client, acc);
    const iss = await issue(client, acc, "g-ordB", expected);
    assert.equal(iss.ok, true, JSON.stringify(iss.reason));
    assert.equal(lastTx(iss.log)?.ok, true, "발급 트랜잭션이 DB에서 성공하지 않았다");
    const log = [];
    const disc = await consumeSafe(spyOn(client, log), acc, `k-${acc}`);
    assert.equal(disc.status, "completed", JSON.stringify(disc));
    assert.ok(log.some((e) => e.name === "QueryCommand" && e.index === "grantId-index" && e.ok === true), "정리 조회(grantId-index)가 성공하지 않았다");
    const g = await readTok(client, GRANT_PK("g-ordB"));
    assert.equal(g?.revoked, true, "발급 뒤 해제가 Grant를 폐기하지 않았다");
  });

  // 무작위 동시 실행: 회차마다 불변식만 단언한다. 승패 횟수는 기록만 하고 회차를 늘리지 않는다.
  test("동시 실행 24회: 허용된 최종 상태만 나온다 (승패 횟수는 기록만 한다)", async () => {
    const ROUNDS = 24;
    const win = { issuance: 0, disconnect: 0, reasons: {} };
    for (let round = 0; round < ROUNDS; round += 1) {
      const client = realClient();
      const acc = uniq("race");
      const gid = `g-race-${round}`;
      const { expected } = await setupIssuance(client, acc);
      const [iss, disc] = await Promise.all([
        issue(client, acc, gid, expected),
        consumeSafe(client, acc, `k-${acc}`),
      ]);
      assert.equal(disc.status, "completed", `회차 ${round}: 해제가 완료되지 않았다 ${JSON.stringify(disc)}`);
      const grant = await readTok(client, GRANT_PK(gid));
      const consent = await readRaw(client, realCommands, consentKey(acc, "cli"));
      assert.notEqual(consent?.disconnectedAt, undefined, `회차 ${round}: 해제 마커가 없다`);
      if (iss.ok) {
        assert.equal(lastTx(iss.log)?.ok, true, `회차 ${round}: 발급 승인데 DB 트랜잭션이 성공하지 않았다`);
        assert.equal(grant?.revoked, true, `회차 ${round}: 발급이 이겼는데 해제 뒤 살아 있는 Grant가 남았다`);
        win.issuance += 1;
      } else {
        assert.ok(["CONSENT_MARKER_REJECTED", "SEAL_REVOKED"].includes(iss.reason), `회차 ${round}: 예상하지 않은 발급 거부 ${iss.reason}`);
        assert.ok(grant === undefined || grant.revoked === true, `회차 ${round}: 해제가 이겼는데 살아 있는 Grant가 남았다`);
        win.reasons[iss.reason] = (win.reasons[iss.reason] ?? 0) + 1;
        win.disconnect += 1;
      }
    }
    console.log(`[ddb-local] 해제·발급 동시 실행 ${ROUNDS}회(기록만): 발급 승 ${win.issuance}, 해제 승 ${win.disconnect}, 거부 사유 ${JSON.stringify(win.reasons)}`);
  });

  // 발급 쓰기(백링크 + Grant)는 끝났고 봉인 확인 전에 해제가 완료된다. 봉인이 마커를 보고 발급을 막아야 한다.
  test("순서 강제 C (쓰기와 봉인 사이에 해제 마커): 해제는 완료되고, 발급은 봉인 폐기로 거부되며, 살아 있는 Grant가 남지 않는다", async () => {
    const client = realClient();
    const acc = uniq("ordC");
    const key = `k-${acc}`;
    const { expected } = await setupIssuance(client, acc);
    let disc = null;
    const iss = await issue(client, acc, "g-ordC", expected, realCommands, async () => {
      if (disc !== null) return;
      disc = await consumeSafe(client, acc, key);
    });
    assert.ok(disc !== null, "전제: 봉인 확인 직전에 해제가 실행됐다");
    assert.equal(disc.status, "completed", JSON.stringify(disc));
    assert.equal(iss.ok, false, "해제 마커 뒤에 발급이 성공했다");
    assert.equal(iss.reason, "SEAL_REVOKED", `거부 이유가 봉인 폐기가 아니다: ${iss.reason}`);
    assert.equal(lastTx(iss.log)?.ok, true, "백링크 트랜잭션이 DB에서 성공하지 않아 봉인 시험이 아니다");
    const g = await readTok(client, GRANT_PK("g-ordC"));
    assert.ok(g === undefined || g.revoked === true, "해제 뒤 살아 있는 Grant가 남았다");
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

// ---- 묘비, 옛 동의 거부, 발급의 마커 조건 단독 시험 ----
describe("DynamoDB Local: 묘비·옛 동의·발급 마커 조건", { skip: SKIP }, () => {
  test("동의 기록이 없으면 해제는 묘비를 만든다 (h3 계약): ttl = 해제 + 보관 기간, backlinkTracked false, consentedAt 없음", async () => {
    const client = realClient();
    const acc = uniq("tomb");
    const pk = consentKey(acc, "cli");
    const r = await storeFor(client, realCommands).disconnect({ accountId: acc, clientId: "cli", disconnectedAt: T0, disconnectId: "d-tomb" });
    assert.equal(r.markerWritten, true, JSON.stringify(r));
    const item = await readRaw(client, realCommands, pk);
    assert.equal(item.disconnectedAt, MARKER(T0));
    assert.equal(item.ttl, T0 + CONSENT_RETENTION_SECONDS);
    assert.equal(item.backlinkTracked, false);
    assert.equal(item.consentedAt, undefined);
  });

  test("마커가 있으면 그보다 옛 동의는 record가 거부하고(마커 조건), 마커 뒤의 새 동의는 받는다", async () => {
    const client = realClient();
    const acc = uniq("late");
    const pk = consentKey(acc, "cli");
    await putRaw(client, realCommands, pk, BRANCHES.h2(T0));
    const store = storeFor(client, realCommands); // 가족 완료 확인은 통과로 둔다: 마커 조건만 시험한다
    const dis = await store.disconnect({ accountId: acc, clientId: "cli", disconnectedAt: T0, disconnectId: "d-late" });
    assert.equal(dis.markerOk, true, JSON.stringify(dis));
    const late = await store.record({ accountId: acc, clientId: "cli", resource: RES, consentedAt: T0 + 5, consentRef: "ref-late", transactionId: "tx-late" });
    assert.equal(late.written, false, `옛 동의(consentedAt ≤ 마커)가 기록됐다: ${JSON.stringify(late)}`);
    const fresh = await store.record({ accountId: acc, clientId: "cli", resource: RES, consentedAt: T0 + 20, consentRef: "ref-new", transactionId: "tx-new" });
    assert.equal(fresh.written, true, JSON.stringify(fresh));
    const item = await readRaw(client, realCommands, pk);
    assert.equal(item.consentRef, "ref-new");
  });

  test("대조: 해제가 없으면 현재 버전의 발급은 성공한다", async () => {
    const client = realClient();
    const acc = uniq("ctl");
    const { expected } = await setupIssuance(client, acc);
    const iss = await issue(client, acc, "g-ctl", expected);
    assert.equal(iss.ok, true, JSON.stringify(iss.reason));
    assert.equal(lastTx(iss.log)?.ok, true, "발급 트랜잭션이 DB에서 성공하지 않았다");
    assert.notEqual(await readTok(client, GRANT_PK("g-ctl")), undefined, "발급 Grant가 DB에 없다");
  });

  test("해제 뒤 새 버전으로 인가 트랜잭션을 다시 넣어도, 마커 조건만이 같은 버전의 발급을 막는다", async () => {
    const client = realClient();
    const acc = uniq("mk");
    const { expected: old } = await setupIssuance(client, acc);
    const dis = await storeFor(client, realCommands).disconnect({ accountId: acc, clientId: "cli", disconnectedAt: T0, disconnectId: "d-mk" });
    assert.equal(dis.markerWritten, true, JSON.stringify(dis));
    const cons = await readRaw(client, realCommands, consentKey(acc, "cli"));
    assert.notEqual(cons.consentVersion, old.version, "전제: 해제가 동의 버전을 바꿨다");
    assert.ok(cons.consentedAt <= cons.disconnectedAt, "전제: 마커가 이 동의를 덮는다");
    const tx = `tx-after-${acc}`;
    await client.send(new lib.PutCommand({ TableName: TABLE, Item: {
      pk: authTxKey(tx), issuedAt: T0 - 100, expiresAt: T0 + 10_000,
      boundRef: cons.consentRef, boundAt: cons.consentedAt, boundVersion: cons.consentVersion,
    } }));
    const iss = await issue(client, acc, "g-mk", { consentRef: cons.consentRef, consentedAt: cons.consentedAt, version: cons.consentVersion, transactionId: tx });
    assert.equal(iss.ok, false, "마커 뒤 발급이 성공했다");
    assert.equal(iss.reason, "CONSENT_MARKER_REJECTED", `거부 이유가 마커 조건이 아니다: ${iss.reason}`);
    assert.equal(lastTx(iss.log)?.reasons?.[1], "ConditionalCheckFailed", "동의 기록(마커) 조건이 DB에서 실패하지 않았다");
    assert.equal(await readTok(client, GRANT_PK("g-mk")), undefined, "마커 뒤 Grant가 남았다");
  });
});

// 엔진 없이도 도는 대조 시험(CI). 같은 발급 경로를 가짜 저장소에서 1건 돌려, 발급 성공이 나오는지 확인한다.
// 실제 엔진 시험이 "발급 승"을 잡지 못하는 어긋남이 생기면 여기서 바로 잡힌다.
test("대조(엔진 없음): 가짜 저장소에서 같은 발급 경로가 성공한다 (실제 엔진 시험의 대조군)", async () => {
  const fake = createFakeDynamo({ schemas: { [TABLE]: ["pk"], [TOK]: ["pk"], [ACCT]: ["accountId"] } });
  const acc = "ctl-fake-acc";
  const { expected } = await setupIssuance(fake.client, acc, fakeCommands);
  const iss = await issue(fake.client, acc, "g-ctl-fake", expected, fakeCommands);
  assert.equal(iss.ok, true, `가짜 저장소 발급이 거부됐다: ${iss.reason}`);
  assert.equal(lastTx(iss.log)?.ok, true, "발급 트랜잭션이 가짜 저장소에서 성공하지 않았다");
  assert.notEqual(await readTok(fake.client, GRANT_PK("g-ctl-fake"), fakeCommands), undefined, "발급 Grant가 가짜 저장소에 없다");
});
