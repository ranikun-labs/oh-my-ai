// 베타 초대 토큰 (RPL-464). 순수 함수만 있다.
//
// - 토큰: 32바이트 랜덤 값을 base64url로 인코딩한 43자 문자열.
// - 저장은 SHA-256 해시만 한다. 원문은 issueInviteToken의 반환값으로만 나간다.
// - 원문을 로그·오류 메시지·저장 항목에 넣지 않는다. 오류 메시지에도 입력 토큰을 되풀이하지 않는다.
// - TTL(72시간)과 1회 사용 판정은 invite-store.mjs가 서버 시각으로 한다.
import crypto from "node:crypto";

export const INVITE_TOKEN_BYTES = 32;
export const INVITE_TTL_SECONDS = 72 * 60 * 60;
const TOKEN_FORMAT = /^[A-Za-z0-9_-]{43}$/;

export class InviteTokenFormatError extends Error {
  constructor() {
    super("초대 토큰 형식이 아니다");
    this.name = "InviteTokenFormatError";
  }
}

/** 형식이 맞는 토큰인지 본다. DB를 조회하기 전 빠른 거부에 쓴다. */
export function isWellFormedInviteToken(token) {
  return typeof token === "string" && TOKEN_FORMAT.test(token);
}

/** 토큰의 SHA-256 hex. 저장·조회에는 이 값만 쓴다. 형식이 틀리면 던진다. */
export function hashInviteToken(token) {
  if (!isWellFormedInviteToken(token)) throw new InviteTokenFormatError();
  return crypto.createHash("sha256").update(token, "utf8").digest("hex");
}

/**
 * 새 토큰을 만든다. 반환값의 token은 이 호출자에게만 돌려주는 원문이고,
 * tokenHash만 저장한다. randomBytes는 테스트에서 주입할 수 있다.
 */
export function issueInviteToken({ randomBytes = crypto.randomBytes } = {}) {
  const bytes = randomBytes(INVITE_TOKEN_BYTES);
  if (!Buffer.isBuffer(bytes) || bytes.length !== INVITE_TOKEN_BYTES) {
    throw new Error("랜덤 바이트 길이가 32가 아니다");
  }
  const token = bytes.toString("base64url");
  return { token, tokenHash: hashInviteToken(token) };
}

// 초대 링크 형식: /invite#t=<token>. 토큰은 URL 조각(fragment)에 둔다. 조각은 서버로 전송되지 않으므로 로그·Referer에 남지 않는다.
// invite-send.mjs는 링크를 만들지 않는다(sender 구현이 이 상수로 만든다). 이 상수가 발송 링크 형식의 기준이다.
export const INVITE_LINK_PATH = "/invite";
export function buildInviteLinkPath(token) {
  if (!isWellFormedInviteToken(token)) throw new InviteTokenFormatError();
  return `${INVITE_LINK_PATH}#t=${token}`;
}
