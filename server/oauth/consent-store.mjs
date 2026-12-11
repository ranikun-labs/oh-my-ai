// 동의 기록 (RPL-448 Lane C, 계약 §10.2·§3.10·§17.2.c, Owner 확정 2026-12-11). 모듈만 만든다. provider·Lambda에는 아직 연결하지 않는다.
//
// - 키: Consent#<accountId>#<clientId> (pk). 계정과 클라이언트마다 기록이 하나다.
// - 쓰기는 UpdateItem 1회뿐이다. 조건식 안에서 판정과 기록이 원자적으로 끝난다. Delete는 없다(Owner 결정).
// - record(새 명시 동의): consentedAt·ttl·계정·클라이언트·리소스·scope를 쓴다. disconnectedAt은 건드리지 않는다.
//   조건: 기존 consentedAt보다 새 값이고, 기존 disconnectedAt보다 새 값일 때만 쓴다(같은 시각은 거부, 엄격한 <).
//   결과는 {written:true} 또는 {written:false, reason:"stale"}. written:false면 호출자는 grant를 발급하지 않는다.
// - disconnect(연결 해제): disconnectedAt을 단조 증가로만 쓴다. 레코드가 없으면 disconnectedAt만 있는 tombstone을 만든다.
//   tombstone이 있으면 동의 레코드가 없을 때 늦게 온 최초 동의(consentedAt ≤ disconnectedAt)를 막는다.
//   ttl은 if_not_exists로만 쓴다. 기존 ttl을 연장하지 않는다.
// - TTL(새 명시 동의만 계산): consentedAt + 8시간(R) + 90일 + 10초. 재사용·판정 경로에서는 갱신하지 않는다.
// - 기간: R = 8시간(재사용 상한, AS 세션과 값이 같지만 별개다). refresh 판정에는 R을 적용하지 않는다.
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

// 새 명시 동의에만 쓰는 TTL 계산. 재사용·판정에서는 호출하지 않는다.
export function consentTtl(consentedAt) {
  return consentedAt + CONSENT_REUSE_WINDOW_SECONDS + CONSENT_RETENTION_SECONDS + CONSENT_TTL_SKEW_SECONDS;
}

// 연결 해제 tombstone의 TTL(같은 공식). 기존 ttl이 있으면 if_not_exists로 그대로 둔다.
export const tombstoneTtl = (disconnectedAt) => consentTtl(disconnectedAt);

const scopeIncludes = (scopeText, required) => typeof scopeText === "string" && scopeText.split(/\s+/).includes(required);

const isNumber = (v) => typeof v === "number" && Number.isFinite(v);

/**
 * @param {object} options
 * @param {{send: Function}} options.client DynamoDB 문서 클라이언트(주입)
 * @param {{UpdateCommand: Function, GetCommand: Function}} options.commands 명령 클래스(주입)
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
     * 새 명시 동의를 기록한다(UpdateItem 1회, 원자적 판정과 기록).
     * @returns {Promise<{written: true} | {written: false, reason: "stale"}>}
     */
    async record({ accountId, clientId, resource, scope = DEFAULT_SCOPE, consentedAt }) {
      if (!isNumber(consentedAt)) throw new Error("consentedAt은 숫자여야 한다");
      const pk = consentKey(accountId, clientId);
      try {
        await send(new commands.UpdateCommand({
          TableName: tableName,
          Key: { pk },
          UpdateExpression: "SET #ca = :new, #ttl = :ttl, #aid = :acc, #cid = :cli, #res = :res, #scp = :scp",
          ConditionExpression: "(attribute_not_exists(#ca) OR #ca < :new) AND (attribute_not_exists(#dc) OR #dc < :new)",
          ExpressionAttributeNames: { "#ca": "consentedAt", "#ttl": "ttl", "#aid": "accountId", "#cid": "clientId", "#res": "resource", "#scp": "scope", "#dc": "disconnectedAt" },
          ExpressionAttributeValues: { ":new": consentedAt, ":ttl": consentTtl(consentedAt), ":acc": accountId, ":cli": clientId, ":res": resource, ":scp": scope },
        }));
        return { written: true };
      } catch (err) {
        if (err?.name === "ConditionalCheckFailedException") return { written: false, reason: "stale" };
        throw err;
      }
    },

    /**
     * 연결 해제 표시. disconnectedAt은 단조 증가만 한다. 이미 더 늦은 표시가 있으면 조건 실패로 아무것도 쓰지 않는다.
     * @returns {Promise<{disconnected: true} | {disconnected: false, reason: "already_later"}>}
     */
    async disconnect({ accountId, clientId, disconnectedAt }) {
      if (!isNumber(disconnectedAt)) throw new Error("disconnectedAt은 숫자여야 한다");
      try {
        await send(new commands.UpdateCommand({
          TableName: tableName,
          Key: { pk: consentKey(accountId, clientId) },
          UpdateExpression: "SET #dc = :at, #ttl = if_not_exists(#ttl, :tomb)",
          ConditionExpression: "attribute_not_exists(#dc) OR #dc < :at",
          ExpressionAttributeNames: { "#dc": "disconnectedAt", "#ttl": "ttl" },
          ExpressionAttributeValues: { ":at": disconnectedAt, ":tomb": tombstoneTtl(disconnectedAt) },
        }));
        return { disconnected: true };
      } catch (err) {
        if (err?.name === "ConditionalCheckFailedException") return { disconnected: false, reason: "already_later" };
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
 * tombstone(consentedAt이 없는 항목)은 무효다.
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
  if (!isNumber(record.consentedAt)) return false; // tombstone 포함
  if (record.accountId !== accountId || record.clientId !== clientId || record.resource !== resource) return false;
  if (!scopeIncludes(record.scope, scope)) return false;

  const cutoffs = [];
  for (const v of [status?.mcpRevokedAfter, record.disconnectedAt]) {
    if (v === undefined || v === null) continue;
    if (!isNumber(v)) return false; // 값이 숫자가 아니면 fail-closed
    cutoffs.push(v);
  }
  const base = cutoffs.length > 0 ? Math.max(...cutoffs) : -Infinity;
  if (!(record.consentedAt > base)) return false; // 같은 시각도 무효(엄격한 >)

  if (forReuse && !(now < record.consentedAt + CONSENT_REUSE_WINDOW_SECONDS)) return false;
  return true;
}
