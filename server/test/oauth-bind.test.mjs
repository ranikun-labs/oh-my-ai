// RPL-448 Lane C 바인딩 쿠키 단위 테스트(B-1, B-2, B-6, 쿠키 속성). 저장소를 쓰지 않는다.
// 라벨(B-1 등)은 lane-c-criteria.md 의 ID를 가리킨다. 상세 입력·기대는 기준 문서 원문과 대조해야 한다(보고 참고).
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { describe, test } from "node:test";
import {
  BIND_COOKIE_NAME, bindCookieHeader, bindingHash, clearBindCookieHeader, isWellFormedBindCookie,
  matchesStoredBindSecret, newBindSecret, storedBindSecretHash,
} from "../oauth/bind.mjs";

describe("B-1 bindSecret: 32바이트 난수, base64url 43자", () => {
  test("새 bindSecret은 43자 base64url이고 매번 다르다", () => {
    const a = newBindSecret();
    const b = newBindSecret();
    assert.equal(a.length, 43);
    assert.match(a, /^[A-Za-z0-9_-]{43}$/);
    assert.notEqual(a, b);
    assert.equal(Buffer.from(a, "base64url").length, 32);
  });
});

describe("B-1 known-answer: 고정 S·U의 바인딩 해시는 독립 계산값과 같다", () => {
  test("S = 0x07 × 32바이트, U = uid-known → 고정 hex 상수", () => {
    const S = Buffer.alloc(32, 7).toString("base64url");
    assert.equal(S, "BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc");
    assert.equal(bindingHash(S, "uid-known"), "dbd05defd5cfcaed0efd919766d339f346036c62d4e9f253d6d6cc7883e0e28a");
  });
});

describe("B-2 bindingHash: lowercase hex SHA-256(\"devai-bind-v1:\" + bindSecret + \":\" + interactionUid)", () => {
  test("공식과 정확히 같은 값이고 소문자 hex 64자다", () => {
    const secret = newBindSecret();
    const uid = "uid-123";
    const expected = crypto.createHash("sha256").update(`devai-bind-v1:${secret}:${uid}`, "utf8").digest("hex");
    assert.equal(bindingHash(secret, uid), expected);
    assert.match(bindingHash(secret, uid), /^[0-9a-f]{64}$/);
  });
  test("입력이 하나라도 다르면 해시가 다르다(client_id·redirect_uri·PKCE는 입력에 없다)", () => {
    const secret = newBindSecret();
    assert.notEqual(bindingHash(secret, "uid-1"), bindingHash(secret, "uid-2"));
    assert.notEqual(bindingHash(secret, "uid-1"), bindingHash(newBindSecret(), "uid-1"));
    assert.equal(bindingHash.length, 2, "시그니처는 (bindSecret, interactionUid)뿐이다");
  });
  test("형식이 틀린 bindSecret이나 빈 uid는 거부한다", () => {
    assert.throws(() => bindingHash("short", "uid"));
    assert.throws(() => bindingHash(newBindSecret(), ""));
  });
});

describe("B-6 쿠키 형식과 저장 해시 비교", () => {
  test("43자 base64url만 통과하고, 콜론·길이 오류·다른 문자는 거부한다", () => {
    const ok = newBindSecret();
    assert.equal(isWellFormedBindCookie(ok), true);
    assert.equal(isWellFormedBindCookie(ok.slice(0, 42)), false, "42자");
    assert.equal(isWellFormedBindCookie(`${ok}A`), false, "44자");
    assert.equal(isWellFormedBindCookie(`${ok.slice(0, 42)}:`), false, "콜론");
    assert.equal(isWellFormedBindCookie(`${ok.slice(0, 42)}+`), false, "+는 base64url이 아니다");
    assert.equal(isWellFormedBindCookie(undefined), false);
  });
  test("쿠키 값을 SHA-256 해시로 비교한다. 다른 값과 형식 오류는 거짓이다", () => {
    const secret = newBindSecret();
    const stored = storedBindSecretHash(secret);
    assert.equal(matchesStoredBindSecret(secret, stored), true);
    assert.equal(matchesStoredBindSecret(newBindSecret(), stored), false);
    assert.equal(matchesStoredBindSecret("not-a-secret", stored), false);
    assert.notEqual(stored, secret, "저장값은 원문이 아니다");
  });
});

describe("쿠키 속성: __Host-devai_bind, HttpOnly, Secure, SameSite=Lax, Path=/, Max-Age=600, Domain 없음", () => {
  test("발급 Set-Cookie 문자열이 계약 속성과 정확히 맞는다", () => {
    const v = newBindSecret();
    const header = bindCookieHeader(v);
    assert.equal(BIND_COOKIE_NAME, "__Host-devai_bind");
    assert.ok(header.startsWith(`__Host-devai_bind=${v}; `));
    for (const part of ["Path=/", "Max-Age=600", "HttpOnly", "Secure", "SameSite=Lax"]) assert.ok(header.split("; ").includes(part), part);
    assert.ok(!/domain/i.test(header), "Domain 속성이 없어야 한다");
  });
  test("삭제 문자열은 Max-Age=0이고 같은 속성을 유지한다", () => {
    const header = clearBindCookieHeader();
    assert.ok(header.startsWith("__Host-devai_bind=; "));
    assert.ok(header.split("; ").includes("Max-Age=0"));
    assert.ok(header.split("; ").includes("Path=/"));
    assert.ok(!/domain/i.test(header));
  });
  test("형식이 틀린 값은 발급하지 않는다", () => {
    assert.throws(() => bindCookieHeader("a:b"));
  });
});
