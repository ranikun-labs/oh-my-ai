// RPL-448 R8 MINOR 신선도 시험. 에폭 조회 도중 70초 창을 넘기면 옛 동의를 쓰지 않는다.
// 가짜 DynamoDB와 가짜 시계만 쓴다. AWS를 호출하지 않는다.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { createFakeDynamo, commands as fakeCommands } from "./oauth/fake-dynamo.mjs";
import { consentKey, createConsentStore } from "../oauth/consent-store.mjs";

const CONS = "r8-freshness-consent-table";
const ACC = "test-only-account";
const CLI = "test-only-client";
const T0 = 1000; // 동의 시각

describe("R8 MINOR · 신선도는 에폭 조회 뒤 쓰기 직전에 다시 본다", () => {
  test("에폭 조회 도중 창(70초)을 넘기면 옛 동의를 쓰지 않고 stale로 거부한다", async () => {
    const ddb = createFakeDynamo({ schemas: { [CONS]: Object.freeze(["pk"]) } });
    const clock = { t: T0 + 10 }; // 시작 시점에는 신선하다
    let advanced = false;
    const hooked = {
      config: { maxAttempts: 1 },
      send: async (cmd) => {
        // 에폭 조회(ClientEpoch#) 도중에 시계를 창 밖으로 옮긴다.
        const isEpochGet = cmd instanceof fakeCommands.GetCommand && String(cmd.input.Key?.pk).startsWith("ClientEpoch#");
        if (isEpochGet && !advanced) {
          advanced = true;
          clock.t = T0 + 200; // T0 < t - 70 이므로 stale
        }
        return ddb.client.send(cmd);
      },
    };
    const store = createConsentStore({
      familyComplete: async () => true,
      client: hooked,
      commands: fakeCommands,
      tableName: CONS,
      now: () => clock.t,
      syncState: () => "synced",
    });
    const r = await store.record({ accountId: ACC, clientId: CLI, resource: "https://m.example.test/mcp", consentedAt: T0, consentRef: "r8-fresh" });
    assert.equal(advanced, true, "전제: 에폭 조회 도중 시계를 옮겼다");
    assert.equal(r.written, false, "창을 넘긴 옛 동의는 쓰지 않는다");
    assert.equal(r.reason, "stale");
    assert.equal(ddb.rawGet(CONS, { pk: consentKey(ACC, CLI) }), undefined, "기록이 남지 않는다");
  });

  test("조회 도중에도 창 안이면 정상으로 쓴다(회귀 가드)", async () => {
    const ddb = createFakeDynamo({ schemas: { [CONS]: Object.freeze(["pk"]) } });
    const clock = { t: T0 + 10 };
    const store = createConsentStore({
      familyComplete: async () => true,
      client: ddb.client,
      commands: fakeCommands,
      tableName: CONS,
      now: () => clock.t,
      syncState: () => "synced",
    });
    const r = await store.record({ accountId: ACC, clientId: CLI, resource: "https://m.example.test/mcp", consentedAt: T0, consentRef: "r8-fresh2" });
    assert.equal(r.written, true);
  });
});
