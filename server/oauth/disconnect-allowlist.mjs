// 연결 해제를 처리할 계정 목록 (RPL-447). 스위치를 켜도 여기 있는 계정만 해제한다.
//
// 설정값은 계정 ID 원문이 아니라 해시다: sha256("devai-disconnect-allow-v1:" + accountId), 소문자 16진수 64자의 쉼표 목록.
// 단독 "all"은 모든 계정이다. 값이 없거나, 비었거나, 형식이 틀리거나, all과 해시가 섞이면 null이다.
// null은 "연결 해제 전체를 닫는다"는 뜻이다. 일부만 맞는 목록을 골라 쓰지 않는다(fail-closed).
import { sha256Hex } from "./dynamo-adapter.mjs";

export const DISCONNECT_ALLOW_ALL = "all";
const HASH_PREFIX = "devai-disconnect-allow-v1:";
const HASH_RE = /^[0-9a-f]{64}$/;

/** 계정 하나의 목록 값(해시). */
export const disconnectAccountHash = (accountId) => sha256Hex(`${HASH_PREFIX}${accountId}`);

/**
 * @param {unknown} raw 환경변수 값. 공백을 다듬지 않는다(형식이 다르면 닫는다).
 * @returns {((accountId: unknown) => boolean) | null} 허용 판정 함수. 설정이 유효하지 않으면 null
 */
export function parseDisconnectAllowlist(raw) {
  if (typeof raw !== "string") return null;
  const usable = (accountId) => typeof accountId === "string" && accountId !== "";
  if (raw === DISCONNECT_ALLOW_ALL) return usable;
  const hashes = raw.split(",");
  if (!hashes.every((h) => HASH_RE.test(h))) return null;
  const allowed = new Set(hashes);
  return (accountId) => usable(accountId) && allowed.has(disconnectAccountHash(accountId));
}
