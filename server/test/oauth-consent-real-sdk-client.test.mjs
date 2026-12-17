// 실제 AWS SDK 클라이언트의 maxAttempts 판독 시험 (RPL-447, 로컬 E2E D-14).
// 운영 클라이언트(runtime-verifier.defaultLoadSdk)는 new DynamoDBClient({ maxAttempts: 1 })를 문서 클라이언트로 감싼다.
// 이 클라이언트의 retryStrategy Provider는 this를 쓴다. 분리 호출하면 던져서 해제 마커가 client_unverified가 됐다.
// 네트워크를 쓰지 않는다(첫 쓰기는 클라이언트 검증에서 끝나거나, 검증을 통과한 뒤 로컬에 없는 엔드포인트에서 실패한다).
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import * as ddb from "@aws-sdk/client-dynamodb";
import * as lib from "@aws-sdk/lib-dynamodb";
import { createConsentStore } from "../oauth/consent-store.mjs";

const mk = (opts) => lib.DynamoDBDocumentClient.from(new ddb.DynamoDBClient({ region: "ap-northeast-2", credentials: { accessKeyId: "x", secretAccessKey: "x" }, endpoint: "http://127.0.0.1:1", ...opts }));

describe("동의 저장소: 실제 SDK 클라이언트 재시도 판독", () => {
  test("maxAttempts 1인 실제 클라이언트는 검증을 통과한다(client_unverified가 아니다)", async () => {
    const store = createConsentStore({ client: mk({ maxAttempts: 1 }), commands: lib, tableName: "t", now: () => 1_800_000_000, syncState: () => "synced" });
    const r = await store.disconnect({ accountId: "a", clientId: "c", disconnectedAt: 1_800_000_000, disconnectId: "d" }).catch((e) => ({ thrown: e.name }));
    assert.notEqual(r.reason, "client_unverified", "정상 설정이 거부되면 안 된다");
  });

  test("maxAttempts 3인 실제 클라이언트는 여전히 거부된다(fail-closed 유지)", async () => {
    const store = createConsentStore({ client: mk({ maxAttempts: 3 }), commands: lib, tableName: "t", now: () => 1_800_000_000, syncState: () => "synced" });
    const r = await store.disconnect({ accountId: "a", clientId: "c", disconnectedAt: 1_800_000_000, disconnectId: "d" });
    assert.equal(r.reason, "client_unverified");
  });

  test("maxAttempts를 정하지 않은 실제 클라이언트(기본 3회)는 거부된다", async () => {
    const client = mk({});
    let built;
    try { built = createConsentStore({ client, commands: lib, tableName: "t", now: () => 1_800_000_000, syncState: () => "synced" }); } catch { return; }
    const r = await built.disconnect({ accountId: "a", clientId: "c", disconnectedAt: 1_800_000_000, disconnectId: "d" });
    assert.equal(r.reason, "client_unverified");
  });
});
