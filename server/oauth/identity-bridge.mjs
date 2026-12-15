// Identity Bridge 로그인 핸드오프 소비 (RPL-448 2단계, YOU-CORE). interactionHandler 주입점에 붙는 어댑터다.
// 계약: harness-foundation-docs platform-v2-auth-contract.md §10.2 4단계, §10.2.b purpose 조건식, §17.2.b 소비 조건.
//
// 이 모듈은 1회용 login_bridge 핸드오프를 소비하고 결과만 돌려준다. AS 세션 생성(oidc-provider interaction 완료)은 아직 연결하지 않는다(NOT_RUN).
// 실패는 모두 같은 거부 응답이다. 소비됨·만료·purpose 불일치·결합값 불일치를 구분해 알려주지 않는다(존재·상태 누설 방지, fail-closed).
// 저장소 장애(스로틀·읽기 실패)는 503 StorageUnavailable이다.
//
// 미확정 값(UNKNOWN, 주입 설정으로만 받는다. 이 파일에 기본값이 없다):
//   - Identity 로그인 URL과 서버 간 호출 인증 방식: D-2 미정(§3.11.9). 이 어댑터는 호출하지 않는다.
//   - 콜백 경로와 nonce 파라미터 이름: 계약에 없다. OAUTH_LOGIN_CALLBACK_PATH, OAUTH_LOGIN_NONCE_PARAM으로 받는다.
import { StorageUnavailableError, sha256Hex } from "./dynamo-adapter.mjs";
import { judgeAccount } from "./account-policy.mjs";

/** 서버 코드의 상수. 요청값에서 읽지 않는다(계약 §10.2.b, R1-N02). */
export const LOGIN_BRIDGE_PURPOSE = "login_bridge";
export const DISCONNECT_PURPOSE = "disconnect";
const GENERIC_DENIED = { ok: false, status: 403, error: "login_denied" };

/**
 * login_bridge 핸드오프를 1회 소비한다.
 * 조건식은 §17.2.b 기존 조건에 purpose를 AND로 더한 것이다. 값은 모두 서버가 정한다.
 * @returns {Promise<{ok: true, accountId: string, clientId: string, consentedAt: number} | {ok: false, status: 403, error: string}>}
 */
export function createLoginBridgeConsumer({ client, commands, tableName, now = () => Math.floor(Date.now() / 1000), accountStatusOf }) {
  if (!client || typeof client.send !== "function") throw new Error("Identity 핸드오프 클라이언트 주입이 없다");
  if (typeof tableName !== "string" || tableName === "") throw new Error("Identity 핸드오프 테이블 이름이 없다");

  return {
    /**
     * @param {object} p
     * @param {string} p.nonce 브라우저가 돌려준 불투명 nonce (원문은 저장하지 않고 해시로만 조회한다)
     * @param {string} p.bindingHash 서버가 쿠키와 자신의 레코드로 다시 계산한 결합값
     * @param {string} p.clientId 대기 중인 인가 요청의 clientId
     */
    async consume({ nonce, bindingHash, clientId }) {
      if (typeof nonce !== "string" || nonce === "" || typeof bindingHash !== "string" || typeof clientId !== "string") {
        return GENERIC_DENIED;
      }
      const at = now();
      let out;
      try {
        out = await client.send(new commands.UpdateCommand({
          TableName: tableName,
          Key: { nonceHash: sha256Hex(nonce) },
          UpdateExpression: "SET #consumedAt = :at",
          ConditionExpression: "attribute_exists(#nonceHash) AND attribute_not_exists(#consumedAt) AND #expiresAt > :at AND #purpose = :loginBridge AND #bindingHash = :binding AND #clientId = :clientId AND attribute_exists(#consentedAt)",
          ExpressionAttributeNames: {
            "#consumedAt": "consumedAt", "#nonceHash": "nonceHash", "#expiresAt": "expiresAt", "#purpose": "purpose",
            "#bindingHash": "bindingHash", "#clientId": "clientId", "#consentedAt": "consentedAt",
          },
          ExpressionAttributeValues: { ":at": at, ":loginBridge": LOGIN_BRIDGE_PURPOSE, ":binding": bindingHash, ":clientId": clientId },
          ReturnValues: "ALL_NEW",
        }));
      } catch (err) {
        if (err?.name === "ConditionalCheckFailedException") return GENERIC_DENIED; // 소비됨·만료·purpose·결합 불일치를 구분하지 않는다
        throw new StorageUnavailableError(err); // 스로틀·읽기·쓰기 장애는 503
      }
      const item = out?.Attributes;
      if (!item || typeof item.accountId !== "string" || item.accountId === "" || typeof item.consentedAt !== "number") {
        return GENERIC_DENIED;
      }
      // 계약 §10.2 4단계: 소비 뒤 account_status와 devAiAccess를 다시 확인한다. 실패하면 세션을 만들지 않는다.
      // 계정 상태 읽기 실패는 503으로 던진다(없음으로 보지 않는다).
      if (typeof accountStatusOf === "function") {
        let status;
        try { status = await accountStatusOf(item.accountId); } catch (err) { throw new StorageUnavailableError(err); }
        if (!judgeAccount(status, { at, stateOnly: true }).ok) return GENERIC_DENIED;
      }
      return { ok: true, accountId: item.accountId, clientId: item.clientId, consentedAt: item.consentedAt };
    },
  };
}

/**
 * disconnect 핸드오프를 1회 소비한다(계약 §10.2.b). consentedAt 조건은 없다.
 * Family 폐기, disconnectId 응답, disconnectKey 재시도 멱등은 아직 없다(차이 목록, NOT_RUN).
 * @returns {Promise<{ok: true, accountId: string, clientId: string, disconnectKey: string} | {ok: false, status: 403, error: string}>}
 */
export function createDisconnectHandoffConsumer({ client, commands, tableName, now = () => Math.floor(Date.now() / 1000) }) {
  if (!client || typeof client.send !== "function") throw new Error("Identity 핸드오프 클라이언트 주입이 없다");
  if (typeof tableName !== "string" || tableName === "") throw new Error("Identity 핸드오프 테이블 이름이 없다");
  return {
    async consume({ nonce, bindingHash, clientId }) {
      if (typeof nonce !== "string" || nonce === "" || typeof bindingHash !== "string" || typeof clientId !== "string") return GENERIC_DENIED;
      const at = now();
      let out;
      try {
        out = await client.send(new commands.UpdateCommand({
          TableName: tableName,
          Key: { nonceHash: sha256Hex(nonce) },
          UpdateExpression: "SET #consumedAt = :at",
          ConditionExpression: "attribute_exists(#nonceHash) AND attribute_not_exists(#consumedAt) AND #expiresAt > :at AND #purpose = :disconnect AND #bindingHash = :binding AND #clientId = :clientId AND attribute_exists(#accountId) AND attribute_exists(#disconnectKey)",
          ExpressionAttributeNames: {
            "#consumedAt": "consumedAt", "#nonceHash": "nonceHash", "#expiresAt": "expiresAt", "#purpose": "purpose",
            "#bindingHash": "bindingHash", "#clientId": "clientId", "#accountId": "accountId", "#disconnectKey": "disconnectKey",
          },
          ExpressionAttributeValues: { ":at": at, ":disconnect": DISCONNECT_PURPOSE, ":binding": bindingHash, ":clientId": clientId },
          ReturnValues: "ALL_NEW",
        }));
      } catch (err) {
        if (err?.name === "ConditionalCheckFailedException") return GENERIC_DENIED;
        throw new StorageUnavailableError(err);
      }
      const item = out?.Attributes;
      if (!item || typeof item.accountId !== "string" || typeof item.disconnectKey !== "string") return GENERIC_DENIED;
      return { ok: true, accountId: item.accountId, clientId: item.clientId, disconnectKey: item.disconnectKey };
    },
  };
}

/**
 * OAuth Lambda의 interactionHandler를 만든다. 콜백 경로 한 곳만 받아들이고, 나머지는 404로 닫는다.
 * 소비에 성공해도 AS 세션은 만들지 않는다(NOT_RUN). 세션 연결 전까지 503 LoginUnavailable로 닫는다(fail-closed).
 * @param {object} opts
 * @param {{consume: Function}} opts.consumer createLoginBridgeConsumer 결과
 * @param {string} opts.callbackPath 콜백 경로(설정 주입, 기본값 없음)
 * @param {string} opts.nonceParam nonce 쿼리 파라미터 이름(설정 주입, 기본값 없음)
 * @param {(query: string) => {nonce?: string, bindingHash?: string, clientId?: string}} [opts.readCallback] 결합값 해석(쿠키·서버 레코드 대조는 세션 연결 PR에서)
 */
export function createLoginInteractionHandler({ consumer, callbackPath, nonceParam, readCallback }) {
  if (typeof callbackPath !== "string" || !callbackPath.startsWith("/")) throw new Error("콜백 경로 설정이 없다");
  if (typeof nonceParam !== "string" || nonceParam === "") throw new Error("nonce 파라미터 설정이 없다");
  return async function loginInteraction({ path, query }) {
    if (path !== callbackPath) return { statusCode: 404, headers: { "content-type": "application/json" }, body: JSON.stringify({ error: "not_found" }) };
    const params = new URLSearchParams(query.replace(/^\?/, ""));
    const nonce = params.get(nonceParam) ?? undefined;
    const bound = typeof readCallback === "function" ? readCallback(query) : {};
    const result = await consumer.consume({ nonce, bindingHash: bound.bindingHash, clientId: bound.clientId });
    if (!result.ok) return { statusCode: 403, headers: { "content-type": "application/json" }, body: JSON.stringify({ error: "login_denied" }) };
    // 소비 성공. AS 세션 생성은 아직 연결하지 않았으므로 성공 응답을 만들지 않는다.
    return { statusCode: 503, headers: { "content-type": "application/json" }, body: JSON.stringify({ error: "LoginUnavailable", error_description: "로그인 세션 연결이 아직 없다." }) };
  };
}

