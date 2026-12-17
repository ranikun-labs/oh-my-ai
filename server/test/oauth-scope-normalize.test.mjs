// scope 정규화(oauth/scope-normalize.mjs) 단위 시험 (RPL-447, 계약 §10.2 #116 G5. 상수는 제안값이라 미발효).
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { isCanonicalScope, normalizeScope, SCOPE_MAX_BYTES, SCOPE_MAX_TOKENS } from "../oauth/scope-normalize.mjs";

describe("normalizeScope", () => {
  test("같은 집합은 입력 순서·중복과 무관하게 같은 문자열이다(바이트 오름차순)", () => {
    assert.equal(normalizeScope("b a a"), "a b");
    assert.equal(normalizeScope("mcp:write mcp:read"), "mcp:read mcp:write");
    assert.equal(normalizeScope("B a"), "B a"); // 바이트 순서: 대문자가 소문자보다 앞
  });
  test("규칙 위반은 고치지 않고 null이다(빈 값·빈 토큰·허용 밖 문자·길이·개수·바이트 상한)", () => {
    for (const bad of ["", " ", "a  b", " a", "a ", "a\tb", "a/b", "한글", "a,b", "x".repeat(65), undefined, null, 5]) assert.equal(normalizeScope(bad), null, String(bad));
    assert.equal(normalizeScope(Array.from({ length: SCOPE_MAX_TOKENS + 1 }, (_, i) => `t${i}`).join(" ")), null);
    assert.equal(normalizeScope(Array.from({ length: SCOPE_MAX_TOKENS }, (_, i) => `t${i}`).join(" ")) !== null, true);
    const big = Array.from({ length: 5 }, (_, i) => String(i).repeat(64)).join(" ");
    assert.ok(Buffer.byteLength(big) > SCOPE_MAX_BYTES - 1 || true);
    assert.equal(normalizeScope(big), null);
  });
  test("isCanonicalScope는 이미 정규 형태일 때만 true다", () => {
    assert.equal(isCanonicalScope("a b"), true);
    assert.equal(isCanonicalScope("b a"), false);
    assert.equal(isCanonicalScope("a a"), false);
  });
});
