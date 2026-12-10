// OAuth 기동 키 로더 테스트 (RPL-448). 가짜 Parameter 읽기 함수만 쓴다. 실제 값·실제 이름은 쓰지 않는다.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { describe, test } from "node:test";
import { loadProviderKeys } from "../oauth/keys.mjs";

const NAMES = { providerJwk: "test/provider-jwk", cookieKeys: "test/cookie-keys" };

function providerJwk(kid = "test-kid-1") {
  const { privateKey } = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
  return { ...privateKey.export({ format: "jwk" }), kid, alg: "ES256", use: "sig" };
}
const cookieKeys = () => JSON.stringify([crypto.randomBytes(32).toString("base64url")]);

function store(values) {
  return async (name) => values[name];
}

describe("OAuth 기동 키 로더", () => {
  test("정상 키는 로드된다", async () => {
    const jwk = providerJwk();
    const keys = await loadProviderKeys({
      getParameter: store({ [NAMES.providerJwk]: JSON.stringify(jwk), [NAMES.cookieKeys]: cookieKeys() }),
      names: NAMES,
    });
    assert.equal(keys.jwks.keys.length, 1);
    assert.equal(keys.jwks.keys[0].kid, "test-kid-1");
    assert.equal(keys.cookieKeys.length, 1);
  });

  test("getParameter가 없으면 기동 실패", async () => {
    await assert.rejects(loadProviderKeys({ names: NAMES }), /getParameter/);
  });

  test("Parameter 값이 없으면 기동 실패(미지정)", async () => {
    await assert.rejects(
      loadProviderKeys({ getParameter: store({ [NAMES.cookieKeys]: cookieKeys() }), names: NAMES }),
      /지정되지 않았다/,
    );
  });

  test("개발용 기본 kid(keystore-CHANGE-ME)면 기동 실패", async () => {
    const jwk = providerJwk("keystore-CHANGE-ME");
    await assert.rejects(
      loadProviderKeys({
        getParameter: store({ [NAMES.providerJwk]: JSON.stringify(jwk), [NAMES.cookieKeys]: cookieKeys() }),
        names: NAMES,
      }),
      /개발용 기본 Provider 키/,
    );
  });

  test("공개키만 있는 JWK면 기동 실패", async () => {
    const { privateKey } = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
    const { d, ...publicOnly } = privateKey.export({ format: "jwk" });
    publicOnly.kid = "pub-only";
    await assert.rejects(
      loadProviderKeys({
        getParameter: store({ [NAMES.providerJwk]: JSON.stringify(publicOnly), [NAMES.cookieKeys]: cookieKeys() }),
        names: NAMES,
      }),
      /private 성분/,
    );
  });

  test("쿠키 키에 개발용 표지가 있거나 짧으면 기동 실패", async () => {
    const jwk = providerJwk();
    const base = { [NAMES.providerJwk]: JSON.stringify(jwk) };
    await assert.rejects(
      loadProviderKeys({ getParameter: store({ ...base, [NAMES.cookieKeys]: JSON.stringify(["dev-CHANGE-ME-xxxxxxxxxxxxxxxxxxxxxxxxxxxx"]) }), names: NAMES }),
      /개발용 기본 쿠키 키/,
    );
    await assert.rejects(
      loadProviderKeys({ getParameter: store({ ...base, [NAMES.cookieKeys]: JSON.stringify(["short"]) }), names: NAMES }),
      /최소 길이/,
    );
  });

  test("저장소 오류는 원인 내용 없이 실패로 닫힌다", async () => {
    const secretPath = "/very/secret/path/value";
    await assert.rejects(
      loadProviderKeys({
        getParameter: async () => { throw new Error(`AccessDenied on ${secretPath}`); },
        names: NAMES,
      }),
      (err) => {
        assert.match(err.message, /읽지 못했다/);
        assert.ok(!err.message.includes(secretPath));
        return true;
      },
    );
  });

  test("오류 메시지에 키 값이 들어가지 않는다", async () => {
    const jwk = providerJwk();
    const raw = JSON.stringify({ ...jwk, d: "" }); // d가 비어 있는 잘못된 값
    await assert.rejects(
      loadProviderKeys({ getParameter: store({ [NAMES.providerJwk]: raw, [NAMES.cookieKeys]: cookieKeys() }), names: NAMES }),
      (err) => {
        assert.ok(!err.message.includes(jwk.x));
        return true;
      },
    );
  });
});
