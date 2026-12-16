// RPL-448 D472-R9-m02: OAuth 운영 DynamoDB 클라이언트의 실효 재시도 횟수는 1이다(계약 (f) W 정의).
// 실제 SDK 클라이언트를 만들지만 AWS를 호출하지 않는다.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { defaultLoadSdk } from "../oauth/runtime-verifier.mjs";

async function resolveSetting(v) {
  return typeof v === "function" ? await v() : v;
}

describe("D472-R9-m02 · OAuth 운영 클라이언트의 실효 maxAttempts는 1이다", () => {
  test("defaultLoadSdk가 만든 클라이언트의 실효 maxAttempts는 1이다", async () => {
    const sdk = await defaultLoadSdk();
    assert.equal(await resolveSetting(sdk.client.config.maxAttempts), 1);
  });
});
