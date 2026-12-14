// 베타 초대 토큰 테스트 (RPL-464). 순수 함수만 검사한다.
import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import {
  INVITE_TOKEN_BYTES, INVITE_TTL_SECONDS, hashInviteToken, isWellFormedInviteToken, issueInviteToken,
  InviteTokenFormatError,
} from "../beta/invite-token.mjs";

test("토큰은 32바이트 랜덤값의 base64url(43자)이고 TTL은 72시간이다", () => {
  assert.equal(INVITE_TOKEN_BYTES, 32);
  assert.equal(INVITE_TTL_SECONDS, 72 * 3600);
  const { token } = issueInviteToken();
  assert.equal(token.length, 43);
  assert.match(token, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(Buffer.from(token, "base64url").length, 32);
});

test("저장용 해시는 SHA-256 hex이고 원문과 다르다", () => {
  const { token, tokenHash } = issueInviteToken();
  assert.match(tokenHash, /^[0-9a-f]{64}$/);
  assert.equal(tokenHash, crypto.createHash("sha256").update(token).digest("hex"));
  assert.notEqual(tokenHash, token);
  assert.equal(hashInviteToken(token), tokenHash);
});

test("randomBytes 주입으로 결정적 값을 검증할 수 있다", () => {
  const fixed = Buffer.alloc(32, 7);
  const { token } = issueInviteToken({ randomBytes: () => fixed });
  assert.equal(token, fixed.toString("base64url"));
});

test("길이가 32바이트가 아닌 랜덤값은 거부한다", () => {
  assert.throws(() => issueInviteToken({ randomBytes: () => Buffer.alloc(16) }), /32/);
});

test("형식이 틀린 토큰은 해시하지 않고 거부하며, 오류 메시지에 입력을 넣지 않는다", () => {
  const bad = "short-secret-value";
  assert.equal(isWellFormedInviteToken(bad), false);
  assert.throws(() => hashInviteToken(bad), (err) => {
    assert.ok(err instanceof InviteTokenFormatError);
    assert.equal(err.message.includes(bad), false);
    return true;
  });
  assert.equal(isWellFormedInviteToken(undefined), false);
});

test("발급 함수의 반환 객체는 원문(token)과 해시(tokenHash) 두 필드뿐이다", () => {
  const result = issueInviteToken();
  // 함수는 저장소를 건드리지 않는다. 저장 쪽에는 해시만 넘어가는 구조를 고정한다.
  assert.deepEqual(Object.keys(result).sort(), ["token", "tokenHash"]);
});

test("초대 링크는 /invite#t=<token> 형식이며 토큰은 조각(fragment)에만 놓인다", async () => {
  const { buildInviteLinkPath, INVITE_LINK_PATH } = await import("../beta/invite-token.mjs");
  const { token } = issueInviteToken();
  const link = buildInviteLinkPath(token);
  assert.equal(INVITE_LINK_PATH, "/invite");
  assert.equal(link, `/invite#t=${token}`);
  assert.equal(link.split("#")[0], "/invite", "경로와 쿼리에는 토큰이 없다");
  assert.throws(() => buildInviteLinkPath("short"), /형식/);
});
