// 테스트용 Core 핸드오프 레코드 (RPL-448 Lane C). Core가 쓰는 모양을 계약(§17.2.b)대로 흉내 낸다. 실제 Core 코드가 아니다.
// Identity 담당 Core 쪽 발급과 devAiAccess 기록은 이 저장소 범위 밖이다. 테스트에서는 이 fake 레코드만 쓴다.
import { sha256Hex } from "../../oauth/dynamo-adapter.mjs";

export const HANDOFF_TABLE = "test-platform-identity-handoff";
export const HANDOFF_TTL_LIFETIME_SECONDS = 10;
export const HANDOFF_LIFETIME_SECONDS = 60;

// 계약 §17.2.b 핸드오프 레코드의 속성 집합. 이 집합이 바뀌면 드리프트 테스트가 실패한다.
// 핸드오프 테이블의 키 스키마(§17.2.b): nonceHash. 가짜 DynamoDB 생성 때 schemas로 넘긴다.
export const HANDOFF_SCHEMAS = Object.freeze({ [HANDOFF_TABLE]: ["nonceHash"] });

export const HANDOFF_FIELDS = Object.freeze([
  "nonceHash", "accountId", "clientId", "bindingHash", "createdAt", "consentedAt", "expiresAt", "ttl",
]);

/**
 * 계약 형식의 핸드오프 레코드를 만든다. nonce 원문은 레코드에 넣지 않고 해시만 넣는다.
 * expiresAt = createdAt + 60, ttl = createdAt + 70 (계약 §17.2.b).
 */
export function makeHandoffRecord({ nonce, accountId, clientId, bindingHash, createdAt, consentedAt = createdAt }) {
  return {
    nonceHash: sha256Hex(nonce),
    accountId,
    clientId,
    bindingHash,
    createdAt,
    consentedAt,
    expiresAt: createdAt + HANDOFF_LIFETIME_SECONDS,
    ttl: createdAt + HANDOFF_LIFETIME_SECONDS + HANDOFF_TTL_LIFETIME_SECONDS,
  };
}

/** 핸드오프 레코드를 가짜 DynamoDB에 넣는다. 키는 nonceHash다. */
export function seedHandoff(ddb, record, table = HANDOFF_TABLE) {
  ddb.rawPut(table, record);
}
