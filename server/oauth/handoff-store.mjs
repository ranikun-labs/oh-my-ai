// 핸드오프 nonce 소비 (RPL-448 Lane C, 계약 §10.2 2단계·§17.2.b). 모듈만 만든다. provider·Lambda에는 아직 연결하지 않는다.
//
// - 핸드오프 레코드는 Core가 쓴다. 이 모듈은 OAuth 쪽 소비만 한다. 쓰기는 소비 표식(consumedAt) 하나다.
// - 키는 sha256hex(nonce)다. nonce 원문은 저장하지도, 로그에 남기지도 않는다.
// - 소비는 조건부 UpdateItem 1회다. 조건이 맞을 때만 consumedAt을 쓰고, 갱신된 항목(ALL_NEW)을 돌려준다.
// - 실패 사유(없음·재사용·만료·바인딩 불일치·clientId 불일치·동의 없음·형식 오류)는 외부에 구분해 주지 않는다.
//   하나의 일반 오류(HandoffRejectedError)만 던진다. 조건이 아닌 저장소 오류는 StorageUnavailableError(503)다.
// - 소비 뒤 판정(judgeAfterConsume)은 같은 계정 상태 읽기 결과로 두 가지를 본다. 결과는 호출자가 쓴다(아래 주석 참고).
import { sha256Hex, StorageUnavailableError } from "./dynamo-adapter.mjs";
import { judgeAccount } from "./account-policy.mjs";

export const NONCE_RE = /^[A-Za-z0-9_-]{43}$/;
// O-2(계약 §5.5): 시계 오차 허용값 10초. 핸드오프 consentedAt이 서버 시계보다 이 값 넘게 미래면 거부한다.
export const O2_SECONDS = 10;

/** 모든 거절 사유를 숨기는 일반 오류. 사유를 메시지나 속성으로 드러내지 않는다. */
export class HandoffRejectedError extends Error {
  constructor() {
    super("핸드오프를 소비할 수 없다");
    this.name = "HandoffRejectedError";
  }
}

const CONDITION_NAMES = {
  "#nh": "nonceHash", "#ca": "consumedAt", "#ea": "expiresAt", "#bh": "bindingHash", "#cid": "clientId", "#cs": "consentedAt",
};
const CONSUME_CONDITION =
  "attribute_exists(#nh) AND attribute_not_exists(#ca) AND #ea > :now AND #bh = :binding AND #cid = :clientId AND attribute_exists(#cs) AND #cs <= :nowPlusO2";

/**
 * @param {object} options
 * @param {{send: Function}} options.client DynamoDB 문서 클라이언트(주입)
 * @param {{UpdateCommand: Function}} options.commands 명령 클래스(주입)
 * @param {string} options.tableName 핸드오프 테이블 이름(§17.2.b)
 */
export function createHandoffStore({ client, commands, tableName }) {
  if (!client || typeof client.send !== "function") throw new Error("DynamoDB 클라이언트 주입이 없다");
  if (typeof tableName !== "string" || tableName === "") throw new Error("핸드오프 테이블 이름이 없다");

  return {
    /**
     * nonce를 한 번만 소비한다.
     * @param {string} nonce 요청으로 받은 원문 nonce(43자 base64url)
     * @param {string} binding 쿠키에서 다시 계산한 bindingHash
     * @param {string} clientId 요청의 client_id
     * @param {number} now 서버 시계(epoch 초)
     * @returns {Promise<object>} 소비된 레코드(ALL_NEW)
     */
    async consume(nonce, binding, clientId, now) {
      // 형식이 틀리면 저장소를 부르지 않는다.
      if (typeof nonce !== "string" || !NONCE_RE.test(nonce)) throw new HandoffRejectedError();
      if (typeof binding !== "string" || binding === "" || typeof clientId !== "string" || clientId === "" || !Number.isFinite(now)) {
        throw new HandoffRejectedError();
      }
      const nonceHash = sha256Hex(nonce);
      let out;
      try {
        out = await client.send(new commands.UpdateCommand({
          TableName: tableName,
          Key: { nonceHash },
          UpdateExpression: "SET #ca = :now",
          ConditionExpression: CONSUME_CONDITION,
          ExpressionAttributeNames: CONDITION_NAMES,
          ExpressionAttributeValues: { ":now": now, ":binding": binding, ":clientId": clientId, ":nowPlusO2": now + O2_SECONDS },
          ReturnValues: "ALL_NEW",
        }));
      } catch (err) {
        if (err?.name === "ConditionalCheckFailedException") throw new HandoffRejectedError();
        throw new StorageUnavailableError(err); // 스로틀·기타 저장소 오류는 503
      }
      return out?.Attributes ?? {};
    },
  };
}

/**
 * 소비 뒤 판정. 계정 상태는 같은 ConsistentRead 읽기 결과로 한 번만 읽는다.
 * - stateOnly: 계정이 ACTIVE이고 GRANTED인지(소비 허용 여부). 재부여 계정의 mcpRevokedAfter는 보지 않는다.
 * - judged: judgeAccount(status, {at: consentedAt}). 동의 시각보다 나중의 차단(mcpRevokedAfter ≥ consentedAt)이 있으면 거부한다.
 *   재부여 뒤 과거 동의의 부활을 막는다(E행). consentedAt은 Core가 기록한 값이다.
 * 두 판정을 모두 내고, 호출자는 세션·grant 발급에 judged까지 통과해야 한다(allowed).
 * @param {{getAccountStatus: Function}} accountStore 계정 상태 읽기(ConsistentRead)
 */
export async function judgeAfterConsume({ accountStore, accountId, consentedAt }) {
  const status = await accountStore.getAccountStatus(accountId);
  const stateOnly = judgeAccount(status, { stateOnly: true });
  const judged = Number.isSafeInteger(consentedAt) ? judgeAccount(status, { at: consentedAt }) : { ok: false, reason: "no_consent_time" };
  return { stateOnly, judged, allowed: stateOnly.ok && judged.ok };
}
