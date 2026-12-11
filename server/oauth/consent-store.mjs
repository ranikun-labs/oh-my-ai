// 동의 기록 (RPL-448 Lane C, 계약 §10.2·§3.10·§17.2.c, Owner 확정 2026-12-11). 모듈만 만든다. provider·Lambda에는 아직 연결하지 않는다.
//
// - 키: Consent#<accountId>#<clientId> (pk). 계정과 클라이언트마다 기록이 하나다.
// - 쓰기는 조건부 Put(기록)과 조건부 Update(연결 해제)뿐이다. Delete는 이 모듈에 없다(Owner 결정: 삭제 금지).
// - consentedAt은 Core가 기록한 명시 동의 시각이다. 이 모듈은 그 값을 그대로 저장하고, 갱신하지 않는다.
// - 기간(Owner 확정): 재사용 상한 R = consentedAt 부터 8시간. 기록 TTL = consentedAt + 8h + 90일 + 10초.
//   R은 AS 세션 8시간과 같은 값이지만 별개다. R은 refresh 판정에는 적용하지 않는다(refresh는 mcpRevokedAfter·disconnectedAt만 본다).
// - 유효 조건: consentedAt > max(mcpRevokedAfter, disconnectedAt). 연결 해제 뒤에는 새로 동의해야 한다.
import { StorageUnavailableError } from "./dynamo-adapter.mjs";

export const CONSENT_REUSE_WINDOW_SECONDS = 8 * 60 * 60; // R: 재사용 상한
export const CONSENT_RETENTION_SECONDS = 90 * 24 * 60 * 60; // 기록 보관(TTL 계산용)
export const CONSENT_TTL_SKEW_SECONDS = 10;
export const DEFAULT_SCOPE = "mcp:read";

export function consentKey(accountId, clientId) {
  if (typeof accountId !== "string" || accountId === "" || typeof clientId !== "string" || clientId === "") {
    throw new Error("동의 키에는 accountId와 clientId가 필요하다");
  }
  // 구분자 '#'이 값에 들어가면 서로 다른 (계정, 클라이언트) 쌍이 같은 키가 된다. 거부한다.
  if (accountId.includes("#") || clientId.includes("#")) throw new Error("동의 키 구성 값에는 '#'을 쓸 수 없다");
  return `Consent#${accountId}#${clientId}`;
}

export function consentTtl(consentedAt) {
  return consentedAt + CONSENT_REUSE_WINDOW_SECONDS + CONSENT_RETENTION_SECONDS + CONSENT_TTL_SKEW_SECONDS;
}

const scopeIncludes = (scopeText, required) => typeof scopeText === "string" && scopeText.split(/\s+/).includes(required);

/**
 * @param {object} options
 * @param {{send: Function}} options.client DynamoDB 문서 클라이언트(주입)
 * @param {{PutCommand: Function, UpdateCommand: Function, GetCommand: Function}} options.commands 명령 클래스(주입)
 * @param {string} options.tableName oauth-state 테이블 이름(§17.2.c)
 */
export function createConsentStore({ client, commands, tableName }) {
  if (!client || typeof client.send !== "function") throw new Error("DynamoDB 클라이언트 주입이 없다");
  if (typeof tableName !== "string" || tableName === "") throw new Error("동의 저장소 테이블 이름이 없다");

  const send = async (command) => {
    try {
      return await client.send(command);
    } catch (err) {
      if (err?.name === "ConditionalCheckFailedException") throw err; // 호출자가 조건 실패를 해석한다
      throw new StorageUnavailableError(err);
    }
  };

  return {
    /**
     * 동의를 기록한다. 기존 기록의 consentedAt보다 새 값이 클 때만 덮어쓴다(과거 동의 부활 방지, 갱신 금지).
     * 조건 실패(더 새 기록이 이미 있음)는 성공으로 본다.
     * @returns {Promise<{recorded: boolean}>}
     */
    async record({ accountId, clientId, resource, scope = DEFAULT_SCOPE, consentedAt }) {
      if (typeof consentedAt !== "number" || !Number.isFinite(consentedAt)) throw new Error("consentedAt은 숫자여야 한다");
      const pk = consentKey(accountId, clientId);
      try {
        await send(new commands.PutCommand({
          TableName: tableName,
          Item: { pk, accountId, clientId, resource, scope, consentedAt, ttl: consentTtl(consentedAt) },
          ConditionExpression: "attribute_not_exists(#pk) OR #ca < :new",
          ExpressionAttributeNames: { "#pk": "pk", "#ca": "consentedAt" },
          ExpressionAttributeValues: { ":new": consentedAt },
        }));
        return { recorded: true };
      } catch (err) {
        if (err?.name === "ConditionalCheckFailedException") return { recorded: false };
        throw err;
      }
    },

    /**
     * 연결 해제 표시(disconnectedAt). 기록이 없거나 더 새 표시가 이미 있으면 아무것도 쓰지 않는다.
     * 삭제하지 않는다. 연결 해제 뒤에는 새 동의가 있어야 재사용된다.
     */
    async disconnect({ accountId, clientId, disconnectedAt }) {
      if (typeof disconnectedAt !== "number" || !Number.isFinite(disconnectedAt)) throw new Error("disconnectedAt은 숫자여야 한다");
      try {
        await send(new commands.UpdateCommand({
          TableName: tableName,
          Key: { pk: consentKey(accountId, clientId) },
          UpdateExpression: "SET #dc = :at",
          ConditionExpression: "attribute_exists(#pk) AND (attribute_not_exists(#dc) OR #dc < :at)",
          ExpressionAttributeNames: { "#pk": "pk", "#dc": "disconnectedAt" },
          ExpressionAttributeValues: { ":at": disconnectedAt },
        }));
        return { disconnected: true };
      } catch (err) {
        if (err?.name === "ConditionalCheckFailedException") return { disconnected: false };
        throw err;
      }
    },

    /** 판정용 조회(ConsistentRead). */
    async get({ accountId, clientId }) {
      const res = await send(new commands.GetCommand({
        TableName: tableName, Key: { pk: consentKey(accountId, clientId) }, ConsistentRead: true,
      }));
      return res?.Item;
    },
  };
}

/**
 * 동의 기록이 지금 재사용 가능한지 본다. 저장되는 값(consentedAt, ttl)은 바꾸지 않는다.
 * @param {object|undefined} record 동의 기록
 * @param {object|undefined|null} status 계정 상태(mcpRevokedAfter를 읽는다)
 * @param {object} opts
 * @param {number} opts.now 서버 시계
 * @param {string} opts.accountId 요청 계정
 * @param {string} opts.clientId 요청 클라이언트
 * @param {string} opts.resource 요청 리소스
 * @param {string} [opts.scope=mcp:read] 요청 scope
 * @param {boolean} [opts.forReuse=false] true면 AS 세션 재사용(R 8시간 적용). refresh 판정은 false다.
 * @returns {boolean}
 */
export function isValidConsent(record, status, { now, accountId, clientId, resource, scope = DEFAULT_SCOPE, forReuse = false }) {
  if (!record || typeof record !== "object") return false;
  if (record.accountId !== accountId || record.clientId !== clientId || record.resource !== resource) return false;
  if (!scopeIncludes(record.scope, scope)) return false;
  if (typeof record.consentedAt !== "number") return false;

  const cutoffs = [];
  for (const v of [status?.mcpRevokedAfter, record.disconnectedAt]) {
    if (v === undefined || v === null) continue;
    if (typeof v !== "number") return false; // 값이 숫자가 아니면 fail-closed
    cutoffs.push(v);
  }
  const base = cutoffs.length > 0 ? Math.max(...cutoffs) : -Infinity;
  if (!(record.consentedAt > base)) return false;

  if (forReuse && !(now < record.consentedAt + CONSENT_REUSE_WINDOW_SECONDS)) return false;
  return true;
}
