// 문서 허브 허용 계정 목록 (RPL-633). 문서 도구와 문서 권한은 이 목록에 있는 계정에게만 열린다.
// 스위치(OHMYAI_DOCUMENT_HUB_TOOLS, OAUTH_DOCUMENT_SCOPES)를 켜는 것만으로는 아무에게도 열리지 않는다.
//
// 설정값: 계정 해시의 쉼표 목록(해시 형식은 account-hash-allowlist.mjs). 전체 허용 값(all)은 없다.
// 값이 없거나, 비었거나, 하나라도 형식이 틀리면 허용 계정은 0명이다(fail-closed).
// OAuth 함수와 MCP 함수가 같은 이름의 값을 각자 읽는다. 값 원문은 로그·응답에 넣지 않는다.
import { parseAccountHashList } from "./account-hash-allowlist.mjs";

export const DOCUMENT_HUB_ACCOUNTS_ENV_NAME = "OHMYAI_DOCUMENT_HUB_ACCOUNT_HASHES";
const HASH_PREFIX = "devai-document-hub-allow-v1:";

/**
 * @param {unknown} raw 환경변수 값
 * @returns {{allowed: (accountId: unknown) => boolean, count: number} | null} 형식이 맞으면 판정기와 계정 수, 아니면 null
 */
export function parseDocumentHubAccounts(raw) {
  return parseAccountHashList(raw, { prefix: HASH_PREFIX, allowAll: false });
}

/**
 * 이 함수 환경의 설정에서 판정기를 만든다. 설정이 틀리면 아무도 허용하지 않는 판정기다(null을 던지지 않는다).
 * @returns {(accountId: unknown) => boolean}
 */
export function documentHubAccountGate(env) {
  const parsed = parseDocumentHubAccounts(env?.[DOCUMENT_HUB_ACCOUNTS_ENV_NAME]);
  return parsed === null ? () => false : parsed.allowed;
}
