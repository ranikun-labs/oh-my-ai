// RPL-448 M-20: Lambda 진입점(lambda-handler.mjs)과 예약 폐기 재처리의 연결(계약 §17.2.c.1).
// 가짜 DynamoDB만 쓴다. AWS 호출은 없다.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { createOAuthLambdaEntry } from "../oauth/lambda-handler.mjs";
import { commands, createFakeDynamo } from "./oauth/fake-dynamo.mjs";

const TABLE = "m20-scheduled-test-table";
const EVENT = Object.freeze({ source: "aws.scheduler", task: "revoke-retry-drain" });
const ON = { OAUTH_REVOKE_RETRY_ENABLED: "true", OAUTH_TOKEN_TABLE: TABLE };
const HTTP_EVENT = {
  version: "2.0", routeKey: "$default", rawPath: "/token", rawQueryString: "", headers: {}, body: "x=1",
  requestContext: { http: { method: "POST", path: "/token", sourceIp: "127.0.0.1" } },
};
const contextWith = (ms) => ({ getRemainingTimeInMillis: () => ms });

function seed(ddb, gid) {
  ddb.rawPut(TABLE, { pk: `Grant#${gid}`, model: "Grant", grantId: gid, payload: { grantId: gid }, issuedAt: 1 });
  ddb.rawPut(TABLE, { pk: `AccessToken#${gid}-t0`, model: "AccessToken", grantId: gid, payload: { grantId: gid }, issuedAt: 1 });
  ddb.rawPut(TABLE, { pk: `RevokeRetry#${gid}`, retryGrantId: gid, retryPending: "1", nextAt: 0, attempts: 0, createdAt: 1 });
}

// 진입점과 호출 기록. HTTP 조립은 기록만 하는 가짜다.
function makeEntry(env, { ddb = createFakeDynamo(), loadDrainSdk } = {}) {
  const calls = { http: 0, loadDeps: 0, sdk: 0 };
  const logs = [];
  const entry = createOAuthLambdaEntry({
    env,
    loadDeps: async () => { calls.loadDeps += 1; return {}; },
    assemble: async () => ({ handler: async () => { calls.http += 1; return { statusCode: 200, body: "http" }; }, service: {} }),
    loadDrainSdk: async () => { calls.sdk += 1; return loadDrainSdk ? loadDrainSdk() : { client: ddb.client, commands }; },
    log: (rec) => logs.push(rec),
  });
  return { entry, calls, logs, ddb };
}

const FULL_HTTP_ENV = {
  OAUTH_ISSUER: "https://auth.example.test", OAUTH_RESOURCE_ID: "https://mcp.example.test/mcp", OAUTH_CLIENT_ID: "client-test-1",
  OAUTH_ACCOUNT_STATUS_TABLE: "s", OAUTH_CONSENT_TABLE: "c", OAUTH_PROVIDER_JWK_PARAM: "/t/jwk", OAUTH_COOKIE_KEYS_PARAM: "/t/cookie",
};

describe("M20-6: 예약 이벤트가 Lambda 진입점에서 폐기 재처리로 이어진다", () => {
  test("켜져 있으면 표식을 찾아 Grant를 폐기하고 토큰과 표식을 지운다. HTTP 조립은 하지 않는다", async () => {
    const { entry, calls, logs, ddb } = makeEntry(ON);
    seed(ddb, "g1");
    const out = await entry({ ...EVENT }, contextWith(60_000));
    assert.equal(out.done, 1);
    assert.equal(ddb.rawGet(TABLE, { pk: "Grant#g1" }).revoked, true);
    assert.equal(ddb.rawGet(TABLE, { pk: "AccessToken#g1-t0" }), undefined);
    assert.equal(ddb.rawGet(TABLE, { pk: "RevokeRetry#g1" }), undefined);
    assert.deepEqual(calls, { http: 0, loadDeps: 0, sdk: 1 });
    assert.equal(logs.filter((r) => r.event === "revoke_retry_run").length, 1);
  });

  test("기본은 꺼짐이다: 값이 정확히 true가 아니면 저장소를 읽지도 쓰지도 않고 끝낸다", async () => {
    for (const v of [undefined, "", "false", "TRUE", "1", " true"]) {
      const { entry, calls, logs, ddb } = makeEntry({ ...ON, OAUTH_REVOKE_RETRY_ENABLED: v });
      seed(ddb, "g1");
      const before = JSON.stringify(ddb.dump());
      assert.deepEqual(await entry({ ...EVENT }, contextWith(60_000)), { status: "disabled" }, String(v));
      assert.equal(JSON.stringify(ddb.dump()), before);
      assert.deepEqual(calls, { http: 0, loadDeps: 0, sdk: 0 });
      assert.deepEqual(logs.map((r) => r.event), ["revoke_retry_disabled"]);
    }
  });

  test("HTTP 요청은 예약 값을 본문·쿼리·헤더·최상위 어디에 넣어도 폐기 재처리에 도달하지 않는다", async () => {
    const { entry, calls, ddb } = makeEntry({ ...FULL_HTTP_ENV, ...ON });
    seed(ddb, "g1");
    const forged = [
      HTTP_EVENT,
      { ...HTTP_EVENT, ...EVENT },
      { ...HTTP_EVENT, body: JSON.stringify(EVENT) },
      { ...HTTP_EVENT, rawQueryString: "source=aws.scheduler&task=revoke-retry-drain", queryStringParameters: { ...EVENT } },
      { ...HTTP_EVENT, headers: { ...EVENT } },
      { httpMethod: "POST", path: "/token", ...EVENT },
    ];
    for (const e of forged) assert.equal((await entry(e, contextWith(60_000))).body, "http");
    assert.equal(calls.http, forged.length);
    assert.equal(calls.sdk, 0);
    assert.ok(ddb.rawGet(TABLE, { pk: "RevokeRetry#g1" }), "표식은 그대로다");
  });

  test("모양이 다른 내부 이벤트는 폐기 재처리로 가지 않는다", async () => {
    const { entry, calls } = makeEntry({ ...FULL_HTTP_ENV, ...ON });
    for (const e of [{}, null, { source: "aws.scheduler" }, { source: "aws.events", task: EVENT.task }, { source: EVENT.source, task: "other" }]) {
      await entry(e, contextWith(60_000));
    }
    assert.equal(calls.sdk, 0);
  });
});

describe("M20-7: 예약 실행의 시간 상한, 중복, 실패", () => {
  test("함수에 남은 시간이 20초보다 짧으면 그보다 먼저 멈추고 남은 후보를 다음 실행으로 넘긴다", async () => {
    const { entry, ddb } = makeEntry(ON);
    seed(ddb, "g1");
    const out = await entry({ ...EVENT }, contextWith(1_000)); // 여유 시간보다 적게 남았다
    assert.equal(out.stoppedBy, "deadline");
    assert.equal(out.done, 0);
    assert.ok(ddb.rawGet(TABLE, { pk: "RevokeRetry#g1" }));
  });

  test("같은 예약이 겹쳐 두 번 실행돼도 결과가 같고 오류가 없다", async () => {
    const { entry, ddb } = makeEntry(ON);
    seed(ddb, "g1");
    seed(ddb, "g2");
    const [a, b] = await Promise.all([entry({ ...EVENT }, contextWith(60_000)), entry({ ...EVENT }, contextWith(60_000))]);
    assert.equal(a.failed + b.failed, 0);
    for (const g of ["g1", "g2"]) {
      assert.equal(ddb.rawGet(TABLE, { pk: `Grant#${g}` }).revoked, true);
      assert.equal(ddb.rawGet(TABLE, { pk: `RevokeRetry#${g}` }), undefined);
    }
    assert.equal((await entry({ ...EVENT }, contextWith(60_000))).candidates, 0);
  });

  test("하나가 실패해도 나머지는 처리하고, 실패한 표식은 다음 시각과 함께 남는다", async () => {
    const { entry, ddb } = makeEntry(ON);
    seed(ddb, "g1");
    seed(ddb, "g2");
    ddb.client.hook = (name, input) => {
      if (name === "UpdateCommand" && input.Key?.pk === "Grant#g1") throw Object.assign(new Error("x"), { name: "AccessDeniedException" });
    };
    const out = await entry({ ...EVENT }, contextWith(60_000));
    assert.equal(out.failed, 1);
    assert.equal(out.done, 1);
    const left = ddb.rawGet(TABLE, { pk: "RevokeRetry#g1" });
    assert.equal(left.attempts, 1);
    assert.ok(left.nextAt > 0);
    assert.equal("ttl" in left, false, "폐기가 확정되지 않은 표식은 자동으로 지워지지 않는다");
  });

  test("실행 전체가 실패하면 호출을 실패로 닫되, 오류와 로그에 원문을 남기지 않는다", async () => {
    const raw = "arn:aws:sts::000000000000:assumed-role/x grant-raw-1";
    const { entry, logs, ddb } = makeEntry(ON);
    ddb.client.hook = () => { throw Object.assign(new Error(raw), { name: "AccessDeniedException" }); };
    await assert.rejects(entry({ ...EVENT }, contextWith(60_000)), (err) => {
      assert.equal(err.message, "revoke_retry_failed");
      assert.equal(err.cause, undefined);
      assert.equal(String(err.stack).includes(raw), false);
      return true;
    });
    const failed = logs.filter((r) => r.event === "revoke_retry_failed");
    assert.deepEqual(failed, [{ level: "error", event: "revoke_retry_failed", errorName: "AccessDeniedException" }]);
    assert.equal(JSON.stringify(logs).includes(raw), false);
  });

  test("SDK 준비 실패, 테이블 이름 누락, 형식이 이상한 오류 이름도 고정된 오류로만 끝난다", async () => {
    const odd = Object.assign(new Error("raw-text"), { name: "name with raw-text" });
    const cases = [
      makeEntry(ON, { loadDrainSdk: async () => { throw odd; } }),
      makeEntry({ OAUTH_REVOKE_RETRY_ENABLED: "true" }),
    ];
    for (const { entry, logs } of cases) {
      await assert.rejects(entry({ ...EVENT }, contextWith(60_000)), { message: "revoke_retry_failed" });
      assert.equal(JSON.stringify(logs).includes("raw-text"), false);
    }
    assert.equal(cases[0].logs.at(-1).errorName, "unknown");
  });
});
