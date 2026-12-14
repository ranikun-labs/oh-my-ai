// 동의 기록 (RPL-448 Lane C, 계약 §10.2·§3.10·§17.2.c, Owner 확정 2026-12-11). 모듈만 만든다. provider·Lambda에는 아직 연결하지 않는다.
//
// - 키: Consent#<accountId>#<clientId> (pk). 계정과 클라이언트마다 기록이 하나다.
// - 쓰기는 UpdateItem뿐이다. 조건식 안에서 판정과 기록이 원자적으로 끝난다. Put·Delete는 없다(Owner 결정).
// - 시계: consentedAt은 Core 시계, disconnectedAt은 OAuth(Lambda) 시계로 찍힌다.
//   해제 마커 = 해제 시각 + O-2(시계 오차 여유 10초). 판정은 저장된 마커를 그대로 쓰고 다시 더하지 않는다.
// - record(새 명시 동의): 신선도(f3) 먼저 확인: consentedAt > now − 70초(OAuth 시계). 거부되면 쓰지 않고 {written:false, reason:"stale"}.
//   (f2) 조건식: consentedAt이 기존 값보다 새 값이고, 해제 마커보다 엄격히 새 값일 때만 쓴다. 같은 UpdateItem에서 ttl을 쓴다.
// - disconnect(연결 해제): disconnectedAt = 해제 시각 + O-2를 단조 증가로만 쓰고, ttl = 해제 시각 + CONSENT_RETENTION_SECONDS로 쓴다.
//   조건: 마커가 없거나 기존 마커보다 엄격히 새 값일 때만 쓴다. 거부된 해제는 마커도 ttl도 바꾸지 않는다.
// - 기간: R = 8시간(재사용 상한, AS 세션과 값이 같지만 별개다). refresh 판정에는 R을 적용하지 않는다.
// - 판정은 모두 OAuth 시계 기준이다. 경계값에서는 거부한다(fail-closed).
//
// 안전 근거: 신선도 확인(now0)과 실제 쓰기(now1) 사이에는 지연이 생길 수 있다(Lambda 일시정지, SDK 재시도).
// 가정: 쓰기 지연은 Lambda 최대 실행 시간 900초 + SDK 재시도 안에 든다. 해제 마커는 90일 이상 남으므로
// 이 지연이 지나도 마커가 사라지지 않고, 옛 동의는 (f2)의 마커 조건에서 막힌다.
// 신선도 70초(f3)는 이 기본 방어 위에 얹는 이중 방어다. 독립 상수로 둔다.
//
// 시계 오차 상수(DEFAULT_CLOCK_SKEW_SECONDS)의 두 용도를 구분한다.
//   - dynamo-adapter에서는 TTL 정리 여유로 쓴다. 판정에는 쓰지 않는다.
//   - 이 파일에서는 해제 마커를 시계 오차만큼 뒤로 미는 데 쓴다(판정 경계에 영향). 값을 바꾸면 판정 경계도 바뀐다.
//   같은 값을 가져오는 이유는 같은 '시계 오차' 개념이기 때문이다. dynamo-adapter 파일은 고치지 않는다.
import { DEFAULT_CLOCK_SKEW_SECONDS, StorageUnavailableError } from "./dynamo-adapter.mjs";

export const CONSENT_REUSE_WINDOW_SECONDS = 8 * 60 * 60; // R: 재사용 상한
export const CONSENT_NINETY_DAYS_SECONDS = 90 * 24 * 60 * 60; // 절대 90일 보관 기간
export const CONSENT_TTL_SKEW_SECONDS = 10; // TTL 여유
// 동의 기록과 해제 마커의 TTL 기준: 8시간 + 90일 + 10초. refresh 절대 수명(90일)보다 길어야 한다(테스트로 고정).
export const CONSENT_RETENTION_SECONDS = CONSENT_REUSE_WINDOW_SECONDS + CONSENT_NINETY_DAYS_SECONDS + CONSENT_TTL_SKEW_SECONDS;
// O-2: 시계 오차 여유. 값은 dynamo-adapter의 DEFAULT_CLOCK_SKEW_SECONDS(10초)를 가져온다. 계약 §16의 O-2 확정 전까지 같은 값이다.
export const CONSENT_DISCONNECT_SKEW_SECONDS = DEFAULT_CLOCK_SKEW_SECONDS;
// (f3) 신선도 창(초). 독립 상수다. 쓰기 지연 방어의 이중 장치이며, 기본 방어는 해제 마커의 긴 TTL이다.
export const CONSENT_FRESHNESS_SECONDS = 70;
export const DEFAULT_SCOPE = "mcp:read";

export function consentKey(accountId, clientId) {
  if (typeof accountId !== "string" || accountId === "" || typeof clientId !== "string" || clientId === "") {
    throw new Error("동의 키에는 accountId와 clientId가 필요하다");
  }
  // 구분자 '#'이 값에 들어가면 서로 다른 (계정, 클라이언트) 쌍이 같은 키가 된다. 거부한다.
  if (accountId.includes("#") || clientId.includes("#")) throw new Error("동의 키 구성 값에는 '#'을 쓸 수 없다");
  return `Consent#${accountId}#${clientId}`;
}

// 새 명시 동의의 TTL. 재사용·판정에서는 호출하지 않는다.
export function consentTtl(consentedAt) {
  return consentedAt + CONSENT_RETENTION_SECONDS;
}

const scopeIncludes = (scopeText, required) => typeof scopeText === "string" && scopeText.split(/\s+/).includes(required);

const isNumber = (v) => typeof v === "number" && Number.isFinite(v);

const defaultNow = () => Math.floor(Date.now() / 1000);

/**
 * @param {object} options
 * @param {{send: Function}} options.client DynamoDB 문서 클라이언트(주입)
 * @param {{UpdateCommand: Function, GetCommand: Function}} options.commands 명령 클래스(주입)
 * @param {string} options.tableName oauth-state 테이블 이름(§17.2.c)
 * @param {() => number} [options.now] OAuth 시계(초). 테스트는 주입한다.
 */
export function createConsentStore({ client, commands, tableName, now = defaultNow }) {
  if (!client || typeof client.send !== "function") throw new Error("DynamoDB 클라이언트 주입이 없다");
  if (typeof tableName !== "string" || tableName === "") throw new Error("동의 저장소 테이블 이름이 없다");
  if (typeof now !== "function") throw new Error("시계 주입이 함수가 아니다");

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
     * 새 명시 동의를 기록한다. 신선도(f3)는 쓰기 전에 먼저 확인하고, 나머지 판정과 기록은 UpdateItem 1회로 한다.
     * @returns {Promise<{written: true} | {written: false, reason: "stale"}>}
     */
    async record({ accountId, clientId, resource, scope = DEFAULT_SCOPE, consentedAt }) {
      if (!isNumber(consentedAt)) throw new Error("consentedAt은 숫자여야 한다");
      const pk = consentKey(accountId, clientId);
      // (f3) 경계 포함 거부: consentedAt == now − 70은 거부한다.
      if (!(consentedAt > now() - CONSENT_FRESHNESS_SECONDS)) return { written: false, reason: "stale" };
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
     * 연결 해제 표시. 마커 = 해제 시각 + O-2, 단조 증가만 한다. ttl = 해제 시각 + 보관 기간(8h+90d+10s).
     * @param {object} p
     * @param {number} p.disconnectedAt OAuth 시계의 해제 시각
     * @returns {Promise<{disconnected: true} | {disconnected: false, reason: "already_later"}>}
     */
    async disconnect({ accountId, clientId, disconnectedAt }) {
      if (!isNumber(disconnectedAt)) throw new Error("disconnectedAt은 숫자여야 한다");
      try {
        await send(new commands.UpdateCommand({
          TableName: tableName,
          Key: { pk: consentKey(accountId, clientId) },
          UpdateExpression: "SET #dc = :tStored, #ttl = :ttl",
          ConditionExpression: "attribute_not_exists(#dc) OR #dc < :tStored",
          ExpressionAttributeNames: { "#dc": "disconnectedAt", "#ttl": "ttl" },
          ExpressionAttributeValues: { ":tStored": disconnectedAt + CONSENT_DISCONNECT_SKEW_SECONDS, ":ttl": disconnectedAt + CONSENT_RETENTION_SECONDS },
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
 * 저장된 해제 마커는 이미 O-2가 더해진 값이다. 여기서 다시 더하지 않는다.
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
