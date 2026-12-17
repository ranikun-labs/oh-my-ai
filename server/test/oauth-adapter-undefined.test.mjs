// oidc-provider payload의 undefined 속성 제거 시험 (RPL-447, 로컬 E2E 3차 /token 500 재현).
// 실제 DynamoDB 문서 클라이언트는 removeUndefinedValues가 없으면 undefined 속성이 든 항목을 marshall에서 던진다.
// 가짜 저장소는 이를 허용하므로, 저장된 항목에 undefined 속성이 남지 않는지를 직접 본다.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { createDynamoAdapterFactory } from "../oauth/dynamo-adapter.mjs";
import { commands, createFakeDynamo } from "./oauth/fake-dynamo.mjs";

const STATE = "undef-state-table";
const NOW = 1_800_000_000;

const hasUndefined = (v) => v !== null && typeof v === "object" && Object.values(v).some((x) => x === undefined || hasUndefined(x));

describe("어댑터: undefined 속성 저장 금지", () => {
  test("payload의 undefined(중첩 포함)는 저장 항목에서 제거되고 나머지 값은 그대로다", async () => {
    const ddb = createFakeDynamo({ schemas: { [STATE]: Object.freeze(["pk"]) } });
    const adapter = createDynamoAdapterFactory({ client: ddb.client, commands, tableName: STATE, now: () => NOW })("Interaction");
    await adapter.upsert("uid-undef-1", { kind: "Interaction", extra: undefined, params: { a: "1", b: undefined }, list: [{ x: 1, y: undefined }], n: null }, 600);
    const row = ddb.rawGet(STATE, { pk: "Interaction#uid-undef-1" });
    assert.equal(hasUndefined(row), false, "저장 항목에 undefined 속성이 없다");
    assert.equal("extra" in row.payload, false);
    assert.deepEqual(row.payload.params, { a: "1" });
    assert.deepEqual(row.payload.list, [{ x: 1 }]);
    assert.equal(row.payload.n, null);
    assert.equal(row.payload.kind, "Interaction");
  });
});
