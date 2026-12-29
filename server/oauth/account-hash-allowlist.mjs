// 계정 해시 목록 파서 (RPL-633). 연결 해제 목록(disconnect-allowlist.mjs)과 문서 허브 목록(document-hub-accounts.mjs)이 함께 쓴다.
// 설정값은 계정 ID 원문이 아니라 해시다: sha256(접두사 + accountId), 소문자 16진수 64자의 쉼표 목록.
// 접두사는 목록마다 다르다. 같은 계정이라도 목록끼리 해시가 같지 않게 한다.
// 의존성이 없다(MCP 서버의 첫 응답 경로가 읽는다).
import crypto from "node:crypto";

const HASH_RE = /^[0-9a-f]{64}$/;

/** 계정 하나의 해시(목록 값). */
export const accountHashOf = (prefix, accountId) => crypto.createHash("sha256").update(`${prefix}${accountId}`, "utf8").digest("hex");

/**
 * 설정 문자열을 허용 판정 함수로 바꾼다. 공백을 다듬지 않는다(형식이 다르면 닫는다).
 * 값이 없거나, 비었거나, 형식이 틀린 항목이 하나라도 있으면 null이다(fail-closed, 일부만 골라 쓰지 않는다).
 * allowAll이 true면 단독 "all"만 전체 허용이다. 그 밖의 경우 "all"은 형식이 틀린 값이다.
 * @returns {{allowed: (accountId: unknown) => boolean, count: number} | null}
 */
export function parseAccountHashList(raw, { prefix, allowAll = false }) {
  if (typeof raw !== "string") return null;
  const usable = (accountId) => typeof accountId === "string" && accountId !== "";
  if (allowAll && raw === "all") return { allowed: usable, count: Infinity };
  const hashes = raw.split(",");
  if (!hashes.every((h) => HASH_RE.test(h))) return null;
  const set = new Set(hashes);
  return { allowed: (accountId) => usable(accountId) && set.has(accountHashOf(prefix, accountId)), count: set.size };
}
