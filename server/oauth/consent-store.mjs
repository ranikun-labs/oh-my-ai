// 동의 기록 (RPL-448 Lane C, 계약 §10.2·§3.10·§17.2.c, Owner 확정 2026-12-11). 모듈만 만든다. provider·Lambda에는 아직 연결하지 않는다.
//
// - 키: Consent#<accountId>#<clientId> (pk). 계정과 클라이언트마다 기록이 하나다.
// - 쓰기는 UpdateItem뿐이다. 조건식 안에서 판정과 기록이 원자적으로 끝난다. Put·Delete는 없다(Owner 결정).
// - 시계: consentedAt은 Core 시계, disconnectedAt은 OAuth(Lambda) 시계로 찍힌다.
//   해제 마커 = 해제 시각 + O-2(시계 오차 여유 10초). 판정은 저장된 마커를 그대로 쓰고 다시 더하지 않는다.
// - record(새 명시 동의): 신선도(f3) 먼저 확인: consentedAt > now − 70초(OAuth 시계). 거부되면 쓰지 않고 {written:false, reason:"stale"}.
//   (f2) 조건식: consentedAt이 기존 값보다 새 값이고, 해제 마커보다 엄격히 새 값일 때만 쓴다. 같은 UpdateItem에서 ttl을 쓴다.
// - disconnect(연결 해제): disconnectedAt = 해제 시각 + O-2를 단조 증가로만 쓴다. ttl = max(기존 ttl, 해제 시각 + 80초 + W)다(Owner 확정 2026-12-14).
//   max는 한 식으로 쓸 수 없어 두 단계다. 1차: 마커와 ttl 하한을 함께 쓴다. 1차가 막히면 재조회로 원인을 보고, ttl이 이미 하한 이상이면 마커만 쓴다.
//   조건: 마커가 없거나 기존 마커보다 엄격히 새 값일 때만 쓴다. 거부된 해제는 마커도 ttl도 바꾸지 않는다.
//   반환은 마커 단계뿐이다. 해제 성공은 Family 폐기 완료까지 포함하며 호출자 책임이다(실패 시 RevokeRetry, 계약 §10.2.a S5).
//   record는 조건 실패·타임아웃을 consentRef 재조회로 구분한다(계약 §10.2 (i)). 재조회 실패는 실제 실패다(fail-closed).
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
// W: 쓰기 지연 상한(초). 계약 확정 전 임시값 1200초다(Lambda 최대 900초 + SDK 재시도 여유). Identity 계약에서 확정한다.
export const DISCONNECT_WRITE_DELAY_BOUND_SECONDS = 1200;
export const DISCONNECT_BASE_TTL_SECONDS = 80;
// 해제 ttl 하한 = 해제 시각 + 80초 + W. 이 값까지는 해제 마커가 쓰기 지연 안에서 사라지지 않는다.
export const DISCONNECT_TTL_FLOOR_SECONDS = DISCONNECT_BASE_TTL_SECONDS + DISCONNECT_WRITE_DELAY_BOUND_SECONDS;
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
  const readItem = async (pk) => (await send(new commands.GetCommand({
    TableName: tableName, Key: { pk }, ConsistentRead: true,
  })))?.Item;

  return {
    /**
     * 새 명시 동의를 기록한다. 신선도(f3)는 쓰기 전에 먼저 확인하고, 판정과 기록은 UpdateItem 1회로 한다.
     * 쓰기 결과가 조건 실패이거나 타임아웃·오류면 ConsistentRead로 다시 읽어 구분한다(계약 §10.2 (i)).
     * - 같은 시도(consentRef·consentedAt 일치, 해제 마커 없음 또는 더 이른 마커)가 이미 적용됐으면 멱등 성공.
     * - 그 밖의 조건 실패는 실제 실패("새 동의 기록 안 됨")다. grant를 발급하지 않는다.
     * - 재조회 자체가 실패하면 실제 실패로 본다(fail-closed).
     * @param {object} p
     * @param {string} p.consentRef 이번 핸드오프 nonce 해시(멱등 판정용). 빈 값이면 거부한다.
     * @returns {Promise<{written: true, idempotent: boolean} | {written: false, reason: "stale" | "write_unknown" | "read_failed"}>}
     */
    async record({ accountId, clientId, resource, scope = DEFAULT_SCOPE, consentedAt, consentRef }) {
      if (!isNumber(consentedAt)) throw new Error("consentedAt은 숫자여야 한다");
      if (typeof consentRef !== "string" || consentRef === "") throw new Error("consentRef가 없다");
      const pk = consentKey(accountId, clientId);
      // (f3) 경계 포함 거부: consentedAt == now − 70은 거부한다. 쓰기 전이므로 명령을 보내지 않는다.
      if (!(consentedAt > now() - CONSENT_FRESHNESS_SECONDS)) return { written: false, reason: "stale" };
      try {
        await client.send(new commands.UpdateCommand({
          TableName: tableName,
          Key: { pk },
          UpdateExpression: "SET #ca = :new, #ttl = :ttl, #aid = :acc, #cid = :cli, #res = :res, #scp = :scp, #cr = :ref",
          ConditionExpression: "(attribute_not_exists(#ca) OR #ca < :new) AND (attribute_not_exists(#dc) OR #dc < :new)",
          ExpressionAttributeNames: { "#ca": "consentedAt", "#ttl": "ttl", "#aid": "accountId", "#cid": "clientId", "#res": "resource", "#scp": "scope", "#dc": "disconnectedAt", "#cr": "consentRef" },
          ExpressionAttributeValues: { ":new": consentedAt, ":ttl": consentTtl(consentedAt), ":acc": accountId, ":cli": clientId, ":res": resource, ":scp": scope, ":ref": consentRef },
        }));
        return { written: true, idempotent: false };
      } catch (err) {
        // 조건 실패·타임아웃·기타 오류 모두 재조회로 판정한다. 타임아웃 뒤에도 쓰기가 적용되었을 수 있다.
        let item;
        try {
          item = await readItem(pk);
        } catch {
          return { written: false, reason: "read_failed" };
        }
        if (appliedBy(item, { consentRef, consentedAt })) return { written: true, idempotent: true };
        if (err?.name === "ConditionalCheckFailedException") return { written: false, reason: "stale" };
        return { written: false, reason: "write_unknown" };
      }
    },

    /**
     * 연결 해제의 마커 단계. 마커 = 해제 시각 + O-2(단조 증가). ttl = max(기존 ttl, 해제 시각 + 80초 + W).
     * 이 반환값은 마커 단계의 결과다. 해제 성공 전체가 아니다.
     * 해제 성공은 마커 기록과 Family 논리적 폐기 완료를 모두 충족해야 한다. Family 폐기는 호출자 책임이다.
     * 폐기가 끝나지 않았거나 결과를 모르면 성공을 반환하지 말고 실패한 grantId를 RevokeRetry로 넘긴다(§10.2.a S5).
     * 같은 해제를 다시 호출하면 멱등이다(markerWritten:false, ttl은 줄지 않는다).
     * @param {object} p
     * @param {number} p.disconnectedAt OAuth 시계의 해제 시각
     * @returns {Promise<{markerOk: true, markerWritten: boolean}>} markerWritten false는 이미 같거나 더 늦은 마커가 있다는 뜻(멱등 성공)
     */
    async disconnect({ accountId, clientId, disconnectedAt }) {
      if (!isNumber(disconnectedAt)) throw new Error("disconnectedAt은 숫자여야 한다");
      const pk = consentKey(accountId, clientId);
      const marker = disconnectedAt + CONSENT_DISCONNECT_SKEW_SECONDS;
      const floor = disconnectedAt + DISCONNECT_TTL_FLOOR_SECONDS;
      const markerCond = "attribute_not_exists(#dc) OR #dc < :d";
      const names = { "#dc": "disconnectedAt", "#ttl": "ttl" };
      // 1차: 마커와 ttl 하한을 한 번에 쓴다. ttl 조건은 하한보다 작을 때만 참이므로 ttl은 줄지 않는다.
      try {
        await client.send(new commands.UpdateCommand({
          TableName: tableName,
          Key: { pk },
          UpdateExpression: "SET #dc = :d, #ttl = :floor",
          ConditionExpression: `(${markerCond}) AND (attribute_not_exists(#ttl) OR #ttl < :floor)`,
          ExpressionAttributeNames: names,
          ExpressionAttributeValues: { ":d": marker, ":floor": floor },
        }));
        return { markerOk: true, markerWritten: true };
      } catch (err) {
        if (err?.name !== "ConditionalCheckFailedException") throw new StorageUnavailableError(err);
      }
      // 1차 조건 실패: 재조회로 어느 조건이 막았는지 본다.
      const item = await readItem(pk);
      const markerPasses = item?.disconnectedAt === undefined || item.disconnectedAt < marker;
      if (!markerPasses) return { markerOk: true, markerWritten: false }; // 이미 같거나 더 늦은 마커: 멱등 성공
      if (!(typeof item?.ttl === "number" && item.ttl >= floor)) {
        // 마커는 통과하는데 ttl이 하한보다 작다. 1차 실패 원인이 설명되지 않으므로 상태를 추측하지 않고 재요청을 요구한다.
        throw new StorageUnavailableError(new Error("disconnect: 1차 실패 원인을 확인할 수 없다. 재요청한다"));
      }
      // 2차: 마커 조건만 보고 마커만 쓴다. ttl은 이미 하한 이상이므로 건드리지 않는다.
      try {
        await client.send(new commands.UpdateCommand({
          TableName: tableName,
          Key: { pk },
          UpdateExpression: "SET #dc = :d",
          ConditionExpression: markerCond,
          ExpressionAttributeNames: { "#dc": "disconnectedAt" },
          ExpressionAttributeValues: { ":d": marker },
        }));
        return { markerOk: true, markerWritten: true };
      } catch (err) {
        if (err?.name === "ConditionalCheckFailedException") return { markerOk: true, markerWritten: false }; // 그 사이 더 늦은 마커가 생김
        throw new StorageUnavailableError(err);
      }
    },

    /** 판정용 조회(ConsistentRead). */
    async get({ accountId, clientId }) {
      return readItem(consentKey(accountId, clientId));
    },

    /**
     * Grant 발급 트랜잭션(TransactWriteItems)에 넣을 Consent ConditionCheck 항목을 만든다(계약 §10.2.a S3).
     * 조건: consentedAt 존재, consentedAt > now − 8시간, disconnectedAt 없음 또는 < consentedAt.
     * 모듈은 식만 만든다. 실제 TransactWrite 연결은 연결 PR 범위다.
     * @returns {{ConditionCheck: object}}
     */
    grantConditionCheck({ accountId, clientId }) {
      return {
        ConditionCheck: {
          TableName: tableName,
          Key: { pk: consentKey(accountId, clientId) },
          ConditionExpression: "attribute_exists(#ca) AND #ca > :lowerR AND (attribute_not_exists(#dc) OR #dc < #ca)",
          ExpressionAttributeNames: { "#ca": "consentedAt", "#dc": "disconnectedAt" },
          ExpressionAttributeValues: { ":lowerR": now() - CONSENT_REUSE_WINDOW_SECONDS },
        },
      };
    },
  };
}

// 재조회 결과가 이번 시도의 적용 상태인지 본다(계약 §10.2 (i)). 해제 마커가 없거나 consentedAt보다 이르면 적용된 것이다.
const appliedBy = (item, { consentRef, consentedAt }) => item !== undefined
  && item.consentRef === consentRef
  && item.consentedAt === consentedAt
  && (item.disconnectedAt === undefined || item.disconnectedAt < consentedAt);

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
