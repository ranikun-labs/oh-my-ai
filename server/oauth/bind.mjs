// 브라우저 바인딩 (RPL-448 Lane C, 계약 §10.3 M-9). 핸드오프 nonce가 시작한 같은 브라우저에서만 소비되게 한다.
//
// - bindSecret: interaction 시작 때 만드는 32바이트 난수(base64url 43자). 쿠키 `__Host-devai_bind`에만 담는다.
//   저장소에는 SHA-256(bindSecret)만 둔다(원문 비밀을 DB에 두지 않는다).
// - bindingHash = lowercase_hex(SHA-256("devai-bind-v1:" + bindSecret + ":" + interactionUid)).
//   client_id·redirect_uri·PKCE는 넣지 않는다(M-9). 그 최종 검증은 clientId 대조로 따로 한다.
// - 이 모듈은 저장소를 읽거나 쓰지 않는다. 호출자가 값을 넣고 뺀다.
import crypto from "node:crypto";

export const BIND_COOKIE_NAME = "__Host-devai_bind";
export const BIND_COOKIE_MAX_AGE_SECONDS = 600;
const BIND_DOMAIN_PREFIX = "devai-bind-v1:";
const SECRET_RE = /^[A-Za-z0-9_-]{43}$/;

/** 새 bindSecret (32바이트, base64url 43자). */
export function newBindSecret() {
  return crypto.randomBytes(32).toString("base64url");
}

/** bindingHash = lowercase hex SHA-256("devai-bind-v1:" + bindSecret + ":" + interactionUid). */
export function bindingHash(bindSecret, interactionUid) {
  if (!SECRET_RE.test(String(bindSecret))) throw new Error("bindSecret 형식이 아니다");
  if (typeof interactionUid !== "string" || interactionUid === "") throw new Error("interactionUid가 없다");
  return crypto.createHash("sha256").update(`${BIND_DOMAIN_PREFIX}${bindSecret}:${interactionUid}`, "utf8").digest("hex");
}

/** 저장소에 두는 값: SHA-256(bindSecret)의 hex. */
export function storedBindSecretHash(bindSecret) {
  if (!SECRET_RE.test(String(bindSecret))) throw new Error("bindSecret 형식이 아니다");
  return crypto.createHash("sha256").update(bindSecret, "utf8").digest("hex");
}

/** 쿠키 값 형식 검증: 43자, base64url 문자만. `:`는 허용하지 않는다. */
export function isWellFormedBindCookie(value) {
  return typeof value === "string" && SECRET_RE.test(value);
}

/** 쿠키로 받은 bindSecret이 저장된 해시와 같은지 본다. 형식이 틀리면 거짓이다. */
export function matchesStoredBindSecret(cookieValue, storedHash) {
  if (!isWellFormedBindCookie(cookieValue) || typeof storedHash !== "string") return false;
  const a = Buffer.from(storedBindSecretHash(cookieValue), "utf8");
  const b = Buffer.from(storedHash, "utf8");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/** 발급용 Set-Cookie 값. Domain 속성은 넣지 않는다(__Host- 규칙). */
export function bindCookieHeader(value) {
  if (!isWellFormedBindCookie(value)) throw new Error("바인딩 쿠키 형식이 아니다");
  return `${BIND_COOKIE_NAME}=${value}; Path=/; Max-Age=${BIND_COOKIE_MAX_AGE_SECONDS}; HttpOnly; Secure; SameSite=Lax`;
}

/** 소비 뒤 지우는 Set-Cookie 값(Max-Age=0). */
export function clearBindCookieHeader() {
  return `${BIND_COOKIE_NAME}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`;
}
