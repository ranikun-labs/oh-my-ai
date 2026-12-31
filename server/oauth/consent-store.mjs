// 동의 기록 (RPL-448 Lane C, 계약 §10.2·§3.10·§17.2.c, Owner 확정 2026-12-11). 모듈만 만든다. provider·Lambda에는 아직 연결하지 않는다.
//
// - 키: Consent#<accountId>#<clientId> (pk). 계정과 클라이언트마다 기록이 하나다.
// - 쓰기는 UpdateItem 또는 그것을 묶은 TransactWrite뿐이다. 조건식 안에서 판정과 기록이 원자적으로 끝난다. Put·Delete는 없다(Owner 결정).
// - 시계: consentedAt은 Core 시계, disconnectedAt은 OAuth(Lambda) 시계로 찍힌다.
//   해제 마커 = 해제 시각 + O-2(시계 오차 여유 10초). 판정은 저장된 마커를 그대로 쓰고 다시 더하지 않는다.
// - record(새 명시 동의): 신선도(f3) 먼저 확인: consentedAt > now − 70초(OAuth 시계). 거부되면 쓰지 않고 {written:false, reason:"stale"}.
//   (f2) 조건식: consentedAt이 기존 값보다 새 값이고, 해제 마커보다 엄격히 새 값일 때만 쓴다. 같은 UpdateItem에서 ttl을 쓴다.
// - disconnect(연결 해제): disconnectedAt = 해제 시각 + O-2(단조 증가). ttl = max(기존 ttl, 해제 + 80초 + W_max), 기록이 없으면 tombstone ttl = 해제 + 8h+90d+10s(Owner 2026-12-14).
//   DynamoDB에는 max가 없어 세 분기(h1 마커만 / h2 마커와 ttl 하한 / h3 tombstone) 중 하나를 쓴다(에폭 증가와 한 TransactWrite, R7 MAJOR-01). 분기는 쓰기 전에 읽은 기존 항목의 ttl로 고르고, 조건 실패 때는 다시 읽어 다시 고른다. 트랜잭션은 ALL_OLD를 주지 않는다(안전한 재시도 상한 3회, 경합 시 unsettled로 실패).
//   마커 조건이 실패하면 멱등 성공이다. Consent 쓰기는 SDK 자동 재시도를 끈 1회 시도다(클라이언트 maxAttempts 1). W_max = W_write 1200 + ε_ttl 10 + m 90 = 1300초는 DEV 검증 후보값이며 검증할 수 없는 전제(P1, ④a 차단)다.
//   조건: 마커가 없거나 기존 마커보다 엄격히 새 값일 때만 쓴다. 거부된 해제는 마커도 ttl도 바꾸지 않는다.
//   반환은 마커 단계뿐이다. 해제 성공은 Family 폐기 완료까지 포함하며 호출자 책임이다(실패 시 RevokeRetry, 계약 §10.2.a S5).
//   record는 조건 실패·타임아웃을 consentRef 재조회로 구분한다(계약 §10.2 (i)). 재조회 실패는 실제 실패다(fail-closed).
// - 기간: R = 8시간(재사용 상한, AS 세션과 값이 같지만 별개다). refresh 판정에는 R을 적용하지 않는다.
// - 판정은 모두 OAuth 시계 기준이다. 경계값에서는 거부한다(fail-closed).
//
// 안전 근거: 신선도 확인(now0)과 실제 쓰기(now1) 사이에는 지연이 생길 수 있다(Lambda 일시정지, SDK 재시도).
// 가정: 쓰기 지연은 W_max 안에 든다. 해제 마커는 기존 항목이면 해제 시각 + 80초 + W_max까지, 항목이 없으면 묘비 8시간+90일+10초까지 남는다.
// 이 지연이 지나도 마커가 사라지지 않고, 옛 동의는 (f2)의 마커 조건에서 막힌다. 기존 TTL은 줄이지 않고 최소한으로만 늘린다(Order안).
// 신선도 70초(f3)는 이 기본 방어 위에 얹는 이중 방어다. 독립 상수로 둔다.
//
// 시계 오차 상수(DEFAULT_CLOCK_SKEW_SECONDS)의 두 용도를 구분한다.
//   - dynamo-adapter에서는 TTL 정리 여유로 쓴다. 판정에는 쓰지 않는다.
//   - 이 파일에서는 해제 마커를 시계 오차만큼 뒤로 미는 데 쓴다(판정 경계에 영향). 값을 바꾸면 판정 경계도 바뀐다.
//   같은 값을 가져오는 이유는 같은 '시계 오차' 개념이기 때문이다. dynamo-adapter 파일은 고치지 않는다.
import { afterSince, hasDocumentScope, supportedScopes } from "./document-scopes.mjs";
import { createHash, randomBytes } from "node:crypto";
import { ACCOUNT_ACTIVE, DEV_AI_GRANTED } from "./account-policy.mjs";
import { DEFAULT_CLOCK_SKEW_SECONDS, StorageUnavailableError, cancellationOf, conflictDelay, grantHistoryKey, logGrantHistory, readGrantHistory } from "./dynamo-adapter.mjs";

// R6: 클라이언트 에폭. 그 클라이언트의 동의 기록·해제가 바뀔 때마다 1씩 늘린다. 키는 클라이언트 단위다(계정 식별자를 넣지 않는다).
export const CLIENT_EPOCH_PREFIX = "ClientEpoch#";
export function clientEpochKey(clientId) {
  return `${CLIENT_EPOCH_PREFIX}${clientId}`;
}
// R6: 동의 기록 버전 토큰. 쓰기마다 새로 만든 난수다. 고정·발급 비교는 같음만 본다(단조 카운터는 쓰지 않는다).
export function newConsentVersion() {
  return randomBytes(16).toString("base64url");
}
// 동의 식별 조건(R6): 기록의 식별값·버전이 같고, 해제 마커가 없거나 기록보다 앞선다. 고정과 발급이 같은 식을 쓴다.
const CONSENT_IDENTITY_CONDITION = "#cr = :cr AND #ca = :ca AND #vt = :vt AND attribute_exists(#ca) AND (attribute_not_exists(#dc) OR #dc < #ca)";
const CONSENT_IDENTITY_NAMES = { "#cr": "consentRef", "#ca": "consentedAt", "#vt": "consentVersion", "#dc": "disconnectedAt" };
// 에폭 읽기(ConsistentRead). 항목이 없으면 0이다.
async function readClientEpochAt(client, commands, tableName, clientId) {
  const out = await client.send(new commands.GetCommand({ TableName: tableName, Key: { pk: clientEpochKey(clientId) }, ConsistentRead: true }));
  const e = out?.Item?.epoch;
  return typeof e === "number" && Number.isFinite(e) ? e : 0;
}
// RPL-447 B-PQ: 사용자별 변경 표식. record()·disconnect()는 Consent# 행에 changedAt(서버 시계, 초)을 남긴다.
// 클라이언트 에폭은 올리지 않는다(사용자 범위 사건이 같은 클라이언트의 다른 사용자 AuthTx를 거부하지 않게 한다).
// 판정: 표식이 AuthTx 시작 시각 − O-2(10초) 이상이면 "시작 뒤에 바뀜"이다(fail-closed). 표식이 없는 옛 행은 바뀌지 않은 것으로 본다.
export const CHANGED_AT_ATTR = "changedAt";
// 시작 시각(ms). AuthTx에 startedAtMs가 없는 옛 행은 startedAt(초)×1000으로 본다.
export function startedAtMsOf(item) {
  if (isNumber(item?.startedAtMs)) return item.startedAtMs;
  if (isNumber(item?.startedAt)) return item.startedAt * 1000;
  return undefined;
}
// 변경 판정의 경계(ms): 시작 시각 − O-2. 표식이 이 값보다 앞설 때만 시작 전의 변경으로 본다. 메모리 판정과 고정 쓰기 조건이 같은 값을 쓴다.
export const changeCutoffMs = (startedAtMs) => startedAtMs - DEFAULT_CLOCK_SKEW_SECONDS * 1000;
// 사용자별 변경 표식 판정(ms). 표식이 경계 이상이면 시작 뒤에 바뀐 것이다(같으면 거부, fail-closed).
// 그 흐름 자신이 남긴 쓰기(changedBy === transactionId)는 제외한다. 표식이 없는 옛 행은 바뀌지 않은 것으로 본다.
export function changedAfterStart(record, startedAtMs, transactionId) {
  if (!isNumber(startedAtMs)) return true;
  if (typeof transactionId === "string" && transactionId !== "" && record?.changedBy === transactionId) return false;
  if (!isNumber(record?.changedAt)) return false;
  return record.changedAt >= changeCutoffMs(startedAtMs);
}
function resolveChangeStamp(values) {
  if (values === undefined || typeof values[":chg"] !== "function") return values;
  return { ...values, ":chg": values[":chg"]() };
}
export function withChangedAt(update, atMs, transactionId) {
  const names = { ...update.ExpressionAttributeNames, "#chg": CHANGED_AT_ATTR };
  const values = { ...update.ExpressionAttributeValues, ":chg": atMs };
  // 주인(changedBy)은 항상 덮어쓴다. 주인이 없는 쓰기(빈 문자열)가 앞선 흐름의 주인을 물려받으면 자기 쓰기 예외가 잘못 붙는다.
  const expr = `${update.UpdateExpression}, #chg = :chg, #cby = :cby`;
  names["#cby"] = "changedBy";
  values[":cby"] = typeof transactionId === "string" && transactionId !== "" ? transactionId : "";
  return { ...update, UpdateExpression: expr, ExpressionAttributeNames: names, ExpressionAttributeValues: values };
}

// 동의 세대 전환(RPL-448 R7 MAJOR-01, #110 F110-R7M01): Consent# 전환을 한 TransactWriteItems로 쓴다. 에폭은 읽은 값 조건만 본다(RPL-447 B-PQ, 사용자 범위는 에폭을 올리지 않는다).
// 에폭만 오르고 Consent#가 옛 값인 중간 상태는 어떤 쓰기에도 남지 않는다. 고정·예약·발급은 같은 세대 안에서만 읽힌다.
// 반환: {written:true} | {conflict:"epoch"|"consent"|"contention"}. 조건 실패 사유를 항목 순서(0=에폭, 1=동의)로 구분한다.
// 그 밖의 실패(타임아웃 포함)는 StorageUnavailableError로 던진다. 호출자가 재조회로 적용 여부를 구분한다.
async function writeConsentGeneration(client, commands, tableName, clientId, consentUpdate, beforeSend, extraChecks = []) {
  const cur = await readClientEpochAt(client, commands, tableName, clientId);
  // R8 MINOR: 신선도는 에폭 조회 뒤, 쓰기 직전에 다시 본다(조회 도중 창을 넘긴 경우를 잡는다). 거부 사유를 돌려주면 쓰지 않는다.
  if (beforeSend) {
    const abort = beforeSend();
    if (abort) return { abort };
  }
  try {
    await client.send(new commands.TransactWriteCommand({
      TransactItems: [
        { ConditionCheck: {
          TableName: tableName,
          Key: { pk: clientEpochKey(clientId) },
          ConditionExpression: cur === 0 ? "attribute_not_exists(#e)" : "#e = :cur",
          ExpressionAttributeNames: { "#e": "epoch" },
          ...(cur === 0 ? {} : { ExpressionAttributeValues: { ":cur": cur } }),
        } },
        // 변경 표식의 시각은 보내기 직전에 읽는다(쓰기 시점이 기준이다. 만든 시점이 아니다). 함수로 넘긴 값만 여기서 푼다.
        { Update: { TableName: tableName, ...consentUpdate, ExpressionAttributeValues: resolveChangeStamp(consentUpdate.ExpressionAttributeValues) } },
        ...extraChecks,
      ],
    }));
    return { written: true };
  } catch (err) {
    if (err?.name !== "TransactionCanceledException") throw new StorageUnavailableError(err);
    const codes = (err.CancellationReasons ?? []).map((r) => r?.Code);
    if (codes[0] === "ConditionalCheckFailed") return { conflict: "epoch" };
    if (codes[1] === "ConditionalCheckFailed") return { conflict: "consent" };
    if (codes.slice(2).includes("ConditionalCheckFailed")) return { conflict: "extra" };
    if (codes.includes("TransactionConflict")) return { conflict: "contention" };
    throw new StorageUnavailableError(err);
  }
}
// 세대 전환을 최대 3회 시도한다. 에폭 경합·충돌은 다시 읽어 재시도하고, 동의 조건 실패는 호출자가 해석하도록 바로 돌려준다.
// 재시도할 때마다(첫 시도 포함) ClientEpoch 읽기 뒤, TransactWrite 직전에 beforeSend()로 판정을 다시 한다(R8 MINOR, 계약 §10.2(f): 재시도는 새 판정 시각으로 한다). 거부 사유를 주면 쓰지 않고 멈춘다.
async function writeConsentGenerationRetrying(client, commands, tableName, clientId, consentUpdate, beforeSend, extraChecks = []) {
  let outcome;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    // 모든 시도(첫 시도 포함)가 쓰기 직전에 신선도를 다시 본다(R8 MINOR).
    outcome = await writeConsentGeneration(client, commands, tableName, clientId, consentUpdate, beforeSend, extraChecks);
    // 추가 조건(발급 이력)의 실패는 같은 조건으로 다시 보내도 풀리지 않는다. 호출자가 다시 읽는다.
    if (outcome.abort || outcome.written || outcome.conflict === "consent" || outcome.conflict === "extra") return outcome;
  }
  return outcome;
}

export const CONSENT_REUSE_WINDOW_SECONDS = 8 * 60 * 60; // R: 재사용 상한
export const CONSENT_NINETY_DAYS_SECONDS = 90 * 24 * 60 * 60; // 절대 90일 보관 기간
export const CONSENT_TTL_SKEW_SECONDS = 10; // TTL 여유
// 동의 기록과 해제 마커의 TTL 기준: 8시간 + 90일 + 10초. refresh 절대 수명(90일)보다 길어야 한다(테스트로 고정).
export const CONSENT_RETENTION_SECONDS = CONSENT_REUSE_WINDOW_SECONDS + CONSENT_NINETY_DAYS_SECONDS + CONSENT_TTL_SKEW_SECONDS;
// O-2: 시계 오차 여유. 값은 dynamo-adapter의 DEFAULT_CLOCK_SKEW_SECONDS(10초)를 가져온다. 계약 §16의 O-2 확정 전까지 같은 값이다.
export const CONSENT_DISCONNECT_SKEW_SECONDS = DEFAULT_CLOCK_SKEW_SECONDS;
// (f3) 신선도 창(초). 독립 상수다. 쓰기 지연 방어의 이중 장치이며, 기본 방어는 해제 마커의 TTL 하한(Order안 최소 연장)이다.
export const CONSENT_FRESHNESS_SECONDS = 70;
// P1 (정본: Identity 인증 계약 §10.2.a P1). 아래 값은 DEV 검증 후보값(Owner 결정)이다.
// 안전성이 증명된 운영 상한이 아니고, 기능 활성화 승인도 아니다. 실측 검증 전까지 활성화 차단 조건이다.
export const W_WRITE_SECONDS = 1200; // W_write: 쓰기 지연 상한(Lambda 최대 900초 + SDK 재시도 여유, 실측 NOT_RUN)
export const EPS_TTL_SECONDS = 10; // ε_ttl: DynamoDB TTL 삭제 지연 여유
export const MARGIN_SECONDS = 90; // m: 추가 안전 여유
// W_max: 신선도 검사(now0)부터 DynamoDB 커밋까지의 최대 지연 상한 = W_write + ε_ttl + m. 1200을 W_max로 쓰지 않는다.
export const W_MAX_SECONDS = W_WRITE_SECONDS + EPS_TTL_SECONDS + MARGIN_SECONDS; // 1300
// 해제 ttl 하한 = 해제 시각 + 80초 + W_max = +1380초(계약 (h) :floor). 기존 레코드의 ttl이 더 길면 줄이지 않는다(h1·h2 분기가 max를 보장).
export const DISCONNECT_FLOOR_OFFSET_SECONDS = 80 + W_MAX_SECONDS; // 1380
export const DEFAULT_SCOPE = "mcp:read";

/**
 * Grant 발급 백링크(RPL-448 연결 해제 Family 폐기용). 동의 기록의 grantIds(String Set)에 grantId를 조건부로 추가한다.
 * 동의 기록이 없으면(조건 실패) 실패다. 어떤 실패든 던진다. 호출자(adapter upsert)가 grant 쓰기를 막는다.
 * 새 인덱스를 쓰지 않는다. 기존 동의 테이블의 항목만 바꾼다.
 */
// 조건(원자적, 발급 직전 판정): 기록이 있고, consentedAt이 재사용 상한(8시간) 안이며, 해제 마커가 동의보다 이르다.
// 조건을 통과하지 못하면 grant를 만들지 않는다. 해제 뒤에 들어온 발급이 목록에서 빠지는 일을 막는다.
export function createGrantBacklink({ client, commands, tableName, accountStatusTable, now = () => Math.floor(Date.now() / 1000), syncState }) {
  if (!client || typeof client.send !== "function") throw new Error("DynamoDB 클라이언트 주입이 없다");
  if (typeof tableName !== "string" || tableName === "") throw new Error("동의 테이블 이름이 없다");
  // 계정 상태 조건 없이 Grant를 쓰지 않는다. 이름이 없으면 만들지 않는다(fail-closed).
  if (typeof accountStatusTable !== "string" || accountStatusTable === "") throw new Error("계정 상태 테이블 이름이 없다");
  // R9-M02: 실제 Grant 쓰기도 시계 판독을 거친다. 판독기가 없으면 만들지 않는다(fail-closed, 쓰기 경로를 조용히 열지 않는다).
  if (typeof syncState !== "function") throw new Error("백링크에는 시계 판독기(syncState)가 필요하다");
  return async function grantBacklink({ accountId, clientId, grantId, expected, extraItems = [], historyItem }) {
    if (typeof grantId !== "string" || grantId === "") throw new Error("grantId가 없다");
    const pk = consentKey(accountId, clientId); // 값이 없으면 던진다
    // 검증한 동의의 결합값(consentRef·consentedAt)이 없으면 쓰지 않는다(fail-closed). 이전 요청이 옛 동의로 Grant를 만드는 경쟁을 막는다.
    if (typeof expected?.consentRef !== "string" || expected.consentRef === "" || !isNumber(expected?.consentedAt)) {
      throw new Error("백링크에는 검증한 동의의 consentRef와 consentedAt이 필요하다");
    }
    // RPL-448 R7 MAJOR-02: 실제 발급 경계. 예약된 인가 트랜잭션(AuthTx)과 동의 기록을 한 TransactWrite에서 확인하고 백링크를 쓴다.
    // (a) AuthTx가 예약됐고 닫히지 않았고 논리 만료 전이며, 고정된 동의 값·버전과 같다. (b) 동의 기록의 식·버전이 고정값과 같고 활성 창 안이다.
    // 백링크는 동의 세대를 바꾸지 않는다(consentVersion 그대로). 예약 성공은 발급 성공이 아니다. 이 쓰기가 성공해야 발급이다.
    if (typeof expected.transactionId !== "string" || expected.transactionId === "" || typeof expected.version !== "string" || expected.version === "") {
      throw new Error("백링크에는 인가 트랜잭션 식별자와 고정된 동의 버전이 필요하다");
    }
    // 전송 직전 시계 판독. 던지거나 synced가 아니면 아무것도 쓰지 않는다(백링크·Grant·code 모두 거부, R9-M02).
    let clockState;
    try { clockState = syncState(); } catch { clockState = undefined; }
    if (clockState !== "synced") throw new Error("시계 판독이 synced가 아니어서 grant를 연결할 수 없다");
    const at = now();
    try {
      await client.send(new commands.TransactWriteCommand({
        TransactItems: [
          { ConditionCheck: {
            TableName: tableName,
            Key: { pk: authTxKey(expected.transactionId) },
            ConditionExpression: "attribute_exists(#pk) AND attribute_exists(#is) AND attribute_not_exists(#cl) AND #ex > :at AND #br = :boundRef AND #ba = :boundAt AND #bv = :boundVersion",
            ExpressionAttributeNames: { "#pk": "pk", "#is": "issuedAt", "#cl": "closedAt", "#ex": "expiresAt", "#br": "boundRef", "#ba": "boundAt", "#bv": "boundVersion" },
            ExpressionAttributeValues: { ":at": at, ":boundRef": expected.consentRef, ":boundAt": expected.consentedAt, ":boundVersion": expected.version },
          } },
          { Update: {
            TableName: tableName,
            Key: { pk },
            UpdateExpression: "ADD #gs :g",
            ConditionExpression: "attribute_exists(#pk) AND attribute_exists(#ca) AND #ca > :lower AND (attribute_not_exists(#dc) OR #dc < #ca) AND #cr = :boundRef AND #ca = :boundAt AND #vt = :boundVersion",
            ExpressionAttributeNames: { "#gs": "grantIds", "#pk": "pk", "#ca": "consentedAt", "#dc": "disconnectedAt", "#cr": "consentRef", "#vt": "consentVersion" },
            ExpressionAttributeValues: { ":g": new Set([grantId]), ":lower": at - CONSENT_REUSE_WINDOW_SECONDS, ":boundRef": expected.consentRef, ":boundAt": expected.consentedAt, ":boundVersion": expected.version },
          } },
          ...extraItems,
          ...(historyItem === undefined ? [] : [historyItem]),
          // 계약 §10.2.a S3·부록 P.6: 계정이 ACTIVE·GRANTED이고 동의가 mcpRevokedAfter보다 뒤일 때만 쓴다. 같은 시각과 행 없음은 거부다.
          // 앞 항목의 위치로 취소 사유를 읽으므로 항상 마지막에 둔다.
          { ConditionCheck: {
            TableName: accountStatusTable,
            Key: { accountId },
            ConditionExpression: "#as = :active AND #da = :granted AND (attribute_not_exists(#mr) OR #mr < :boundAt)",
            ExpressionAttributeNames: { "#as": "accountStatus", "#da": "devAiAccess", "#mr": "mcpRevokedAfter" },
            ExpressionAttributeValues: { ":active": ACCOUNT_ACTIVE, ":granted": DEV_AI_GRANTED, ":boundAt": expected.consentedAt },
          } },
        ],
      }));
      // 이 grant가 근거로 삼은 동의 시각. 조건으로 고정값과 같음을 확인했으므로 그 값을 그대로 돌려준다.
      return { consentedAt: expected.consentedAt };
    } catch (err) {
      // 조건 실패(AuthTx, 동의 기록, 계정 상태가 맞지 않음)만 "연결 불가"다. 처리량·충돌 등 그 밖의 취소는 저장소 장애로 본다(재시도 가능).
      const reasons = (err?.CancellationReasons ?? []).map((r) => r?.Code);
      const conditional = err?.name === "ConditionalCheckFailedException" || reasons.includes("ConditionalCheckFailed");
      // 계정 상태가 맞지 않으면 다시 보내도 풀리지 않는다. 다른 사유와 겹쳐도 먼저 거부한다. 호출자는 구분 코드로 장애(503)와 나눈다.
      if (reasons[2 + extraItems.length + (historyItem === undefined ? 0 : 1)] === "ConditionalCheckFailed") {
        throw Object.assign(new Error("계정 상태가 유효하지 않아 grant를 연결할 수 없다"), { code: "ACCOUNT_STATUS_REJECTED" });
      }
      // 추가 항목(Grant 쓰기)만 조건 실패면 구분 코드를 단다. 호출자가 발급 거부로 바꾼다(R8 MAJOR).
      if (extraItems.length > 0 && reasons[0] !== "ConditionalCheckFailed" && reasons[1] !== "ConditionalCheckFailed" && reasons[2] === "ConditionalCheckFailed") {
        const grantErr = new Error("grant 쓰기 조건이 맞지 않아 발급을 막는다");
        grantErr.code = "GRANT_PUT_REJECTED";
        throw grantErr;
      }
      // 발급 이력(마지막 항목)의 조건만 실패했거나 다른 트랜잭션과 겹치기만 했으면 표시를 단다(RPL-619).
      // 취소된 트랜잭션은 아무것도 쓰지 않았으므로, 호출자가 이력을 다시 읽어 제한된 횟수만 다시 보낸다.
      if (historyItem !== undefined) {
        const { conditionFailedAt, onlyConflict, tooLarge } = cancellationOf(err);
        if (tooLarge) logGrantHistory("oauth_grant_history_too_large"); // 다시 보내지 않는다. 자리를 만들려고 목록을 줄이지도 않는다
        if (conditionFailedAt[0] === 2 + extraItems.length || onlyConflict) throw Object.assign(new StorageUnavailableError(err), { retryGrantWrite: true });
      }
      if (conditional) throw new Error("동의 기록 또는 인가 트랜잭션이 유효하지 않아 grant를 연결할 수 없다");
      throw new StorageUnavailableError(err);
    }
  };
}

/**
 * Grant 쓰기 뒤 봉인 확인(연결 해제와 발급 경쟁 봉쇄). 발급이 백링크 뒤 Grant를 쓰는 사이에 해제 마커가 찍히면,
 * 열거가 그 Grant를 놓칠 수 있다. 그래서 쓰기 뒤 ConsistentRead로 마커를 다시 본다.
 *   - 마커가 없거나 마커 < 이 grant의 consentedAt이면 true(봉인 유지).
 *   - 마커 >= consentedAt이면 false(이 grant는 해제 대상이다. 호출자가 폐기하고 발급을 막는다).
 *   - 읽기 실패는 던진다(호출자가 발급을 막는다).
 * 순서 근거: 쓰기(t1) → 봉인 읽기(t2). 마커가 t2 뒤에 찍히면 마커 뒤의 열거(ConsistentRead)는 t1의 항목을 본다.
 */
export function createGrantSeal({ client, commands, tableName }) {
  if (!client || typeof client.send !== "function") throw new Error("봉인 확인 클라이언트 주입이 없다");
  if (typeof tableName !== "string" || tableName === "") throw new Error("봉인 확인 테이블 이름이 없다");
  return async function grantSeal({ accountId, clientId, consentedAt }) {
    if (!isNumber(consentedAt)) throw new Error("봉인 확인에는 grant의 consentedAt이 필요하다");
    const out = await client.send(new commands.GetCommand({ TableName: tableName, Key: { pk: consentKey(accountId, clientId) }, ConsistentRead: true }));
    const rec = out?.Item;
    // 동의 기록 부재는 마커 부재와 다르다. 발급 직후 기록이 없으면 봉인을 증명할 수 없다(fail-closed, 호출자가 발급을 막는다).
    if (rec === undefined) throw new Error("봉인 확인: 동의 기록이 없다");
    const marker = rec.disconnectedAt;
    return marker === undefined || (isNumber(marker) && marker < consentedAt);
  };
}

/**
 * 동의 기록의 grantIds를 배열로 읽는다.
 * - 기록이 있고 grantIds가 유효한 Set·배열이면 목록이다(빈 목록은 증명된 빈 목록이다).
 * - 기록이 없거나, grantIds가 없거나, 형식이 다르거나, 원소가 문자열이 아니면 null이다(확정 불가). 빈 목록으로 바꾸지 않는다.
 */
export function grantIdsOf(record) {
  if (record === undefined || record === null || typeof record !== "object") return null;
  const raw = record.grantIds;
  const list = raw instanceof Set ? [...raw] : Array.isArray(raw) ? [...raw] : null;
  if (list === null || !list.every((id) => typeof id === "string" && id !== "")) return null;
  return list;
}

export function consentKey(accountId, clientId) {
  if (typeof accountId !== "string" || accountId === "" || typeof clientId !== "string" || clientId === "") {
    throw new Error("동의 키에는 accountId와 clientId가 필요하다");
  }
  // 구분자 '#'이 값에 들어가면 서로 다른 (계정, 클라이언트) 쌍이 같은 키가 된다. 거부한다.
  if (accountId.includes("#") || clientId.includes("#")) throw new Error("동의 키 구성 값에는 '#'을 쓸 수 없다");
  return `Consent#${accountId}#${clientId}`;
}

// 인가 트랜잭션 키(D6). 트랜잭션 식별자는 서버가 만든 interaction cid다. oidc-provider가 최초 /authorize에서 만들고
// 로그인·재개에서 그대로 운반한다(불변). 요청 파라미터 해시는 쓰지 않는다(다른 계정·같은 파라미터의 요청을 구분하지 못한다).
const TX_ID_PATTERN = /^[A-Za-z0-9_-]{10,128}$/;
/**
 * 재인증 뒤 재개용 새 인가 트랜잭션의 식별자(RPL-447 R5-m1 (ii)). 옛 트랜잭션의 cid에서 결정적으로 만든다.
 * 로그인 시작의 상호작용 uid와 재개된 동의 단계의 uid는 다르다(oidc가 재개 때 새 상호작용을 쓴다). cid만 둘 사이에서 같다.
 * step2가 옛 트랜잭션을 닫으면서 이 식별자로 새 트랜잭션을 연다. 재개 요청은 이 식별자로만 동의 단계를 진행한다.
 */
export function continuationTxId(cid) {
  if (typeof cid !== "string" || cid === "") throw new Error("재개 트랜잭션 식별자 입력이 없다");
  return `cont-${createHash("sha256").update(cid).digest("hex")}`;
}

export function authTxKey(transactionId) {
  if (typeof transactionId !== "string" || !TX_ID_PATTERN.test(transactionId)) throw new Error("인가 트랜잭션 식별자가 올바르지 않다");
  return `AuthTx#${transactionId}`;
}

// 새 명시 동의의 TTL. 재사용·판정에서는 호출하지 않는다.
export function consentTtl(consentedAt) {
  return consentedAt + CONSENT_RETENTION_SECONDS;
}

const scopeIncludes = (scopeText, required) => typeof scopeText === "string" && scopeText.split(/\s+/).includes(required);
// 저장된 동의가 요청한 권한을 모두 담는지 본다. 문서 권한(RPL-633, 발효 전, 기본 꺼짐)은 스위치가 켜졌고 기준 시각(since) 뒤의 동의일 때만 인정한다.
// 켜져 있어도 모르는 권한이 섞였거나 mcp:read가 없는 요청은 담지 않은 것으로 본다.
function consentCovers({ scope: recordScope, consentedAt }, requested, since, documentScopes) {
  const tokens = typeof requested === "string" ? requested.split(" ") : [];
  if (!hasDocumentScope(tokens)) return scopeIncludes(recordScope, requested);
  if (!afterSince(consentedAt, since)) return false;
  const known = supportedScopes(documentScopes); // 스위치 단계보다 넓은 권한은 인정하지 않는다(RPL-633)
  return tokens.includes(DEFAULT_SCOPE) && tokens.every((t) => known.includes(t) && scopeIncludes(recordScope, t));
}

const isNumber = (v) => typeof v === "number" && Number.isFinite(v);

const defaultNow = () => Math.floor(Date.now() / 1000);

// 해제 마커 조건 M: 저장된 마커가 없거나 새 마커보다 엄격히 이르면 참이다(단조 증가).
const markerPasses = (item, marker) => item?.disconnectedAt === undefined || item.disconnectedAt < marker;

// 해제 분기 선택(계약 (h)): 쓰기 전에 읽은 기존 항목의 ttl로 고른다.
// ttl 없음 → h3(tombstone), ttl ≥ 하한 → h1(마커만), ttl < 하한 → h2(마커와 ttl 하한).
// 저수준 값 정규화(I-M01). 읽은 항목이 {N:"1500"}·{S:"..."} 저수준 형태로 와도 같은 판정을 한다. 일반 값이면 그대로 둔다.
// 필요한 속성을 숫자나 없음으로 바꿀 수 없으면 ok:false다(fail-closed). 확인되지 않은 항목으로 멱등 성공을 내지 않는다.
const UNRECOGNIZED = Symbol("unrecognized");
const NEEDED_OLD_ATTRIBUTES = ["disconnectedAt", "ttl"];
export function normalizeOldItem(raw, needed = NEEDED_OLD_ATTRIBUTES) {
  if (raw === undefined) return { ok: true, item: undefined };
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return { ok: false };
  const item = {};
  for (const [k, v] of Object.entries(raw)) {
    let value = v;
    if (v !== null && typeof v === "object" && !Array.isArray(v)) {
      const kinds = Object.keys(v);
      if (kinds.length === 1 && kinds[0] === "N" && typeof v.N === "string" && /^-?\d+$/.test(v.N) && Number.isSafeInteger(Number(v.N))) value = Number(v.N);
      else if (kinds.length === 1 && kinds[0] === "S" && typeof v.S === "string") value = v.S;
      else value = UNRECOGNIZED;
    }
    if (value === UNRECOGNIZED) {
      if (needed.includes(k)) return { ok: false };
      continue;
    }
    item[k] = value;
  }
  for (const k of needed) {
    if (item[k] !== undefined && !isNumber(item[k])) return { ok: false };
  }
  return { ok: true, item };
}

// 실효 재시도 수 판독(I-M02). 값이 함수(Provider)면 await로 실제 값을 읽는다. 판독할 수 없으면 거부한다.
// 실제 SDK의 설정 Provider(예: retryStrategy)는 this를 쓴다. 분리해서 부르면 "maxAttemptsProvider" 읽기 오류로 던져
// 정상 설정(maxAttempts 1)도 거부된다(로컬 E2E D-14: 연결 해제 마커가 client_unverified로 incomplete). 그래서 소유 객체를 this로 묶어 부른다.
const resolveSetting = async (setting, owner) => (typeof setting === "function" ? await setting.call(owner) : setting);
async function effectiveAttempts(client) {
  const cfg = client?.config;
  if (cfg?.maxAttempts === undefined) throw new Error("maxAttempts 미설정(판독 불가)");
  const top = await resolveSetting(cfg.maxAttempts, cfg);
  if (top !== 1) throw new Error("실효 maxAttempts가 1이 아니다");
  if (cfg.retryStrategy !== undefined) {
    const strategy = await resolveSetting(cfg.retryStrategy, cfg);
    const inner = await resolveSetting(strategy?.maxAttempts, strategy);
    if (inner !== 1) throw new Error("retryStrategy의 실효 maxAttempts가 1이 아니거나 판독할 수 없다");
  }
}

/** 해제가 표시를 쓰는 순간 동의 기록이 없었다는 확인(RPL-619). 불리언 true만 유효하고, consentedAt이 생긴 뒤에는 판정에 쓰지 않는다. */
export const CONSENT_ABSENT_FIELD = "consentAbsentAtDisconnect";
/** 재동의는 같은 쓰기에서 부재 확인 기록을 지운다(DEC-183). 그 뒤의 해제는 Grant 목록으로만 판정한다. 완성된 SET 식 뒤에 붙인다. */
export const clearConsentAbsence = (update) => ({
  ...update,
  UpdateExpression: `${update.UpdateExpression} REMOVE #ab`,
  ExpressionAttributeNames: { ...update.ExpressionAttributeNames, "#ab": CONSENT_ABSENT_FIELD },
});

/**
 * 새 동의 행에 이전 Grant 목록을 이어 붙인다(RPL-619, 계약 §10.2.a "목록 이어받기"). 이후 해제가 이전 권한까지 폐기하게 한다.
 * 목록은 해제 대상을 찾는 데만 쓴다. 완성된 SET 식의 끝에 붙이므로 REMOVE를 붙이기 전에 부른다. 이력이 없으면 그대로 둔다.
 */
export const withCarriedGrants = (update, history) => (history === undefined ? update : {
  ...update,
  UpdateExpression: `${update.UpdateExpression}, #gs = :gs`,
  ExpressionAttributeNames: { ...update.ExpressionAttributeNames, "#gs": "grantIds" },
  ExpressionAttributeValues: { ...update.ExpressionAttributeValues, ":gs": new Set(history.grants.keys()) },
});

const RECORD_RETRY = Symbol("record-retry");

const chooseDisconnectBranch = (old, floor, canConfirmAbsence) => {
  if (old === undefined && canConfirmAbsence) return "h3Absent";
  if (typeof old?.ttl !== "number") return "h3";
  return old.ttl >= floor ? "h1" : "h2";
};

/**
 * @param {object} options
 * @param {{send: Function}} options.client DynamoDB 문서 클라이언트(주입)
 * @param {{UpdateCommand: Function, GetCommand: Function}} options.commands 명령 클래스(주입)
 * @param {string} options.tableName oauth-state 테이블 이름(§17.2.c)
 * @param {() => number} [options.now] OAuth 시계(초). 테스트는 주입한다.
 * @param {() => string} [options.syncState] 시계 동기화 상태 판독. "synced"일 때만 시계를 믿는다. 없거나 다른 값이면 UNKNOWN으로 보고 판정을 거부한다(계약 (k), fail-closed).
 */
/**
 * S6 완료 확인(계약 §10.2.a S6 (나)). 해제 마커 시각(disconnectedAt) 기준 범위 안 Grant(consentedAt <= disconnectedAt, 또는 근거 시각 없는 부재 후보)가
 * 모두 revoked이거나 없음이면 true다. 열거가 불완전하거나 확인이 실패하면 false다(호출자는 false를 "처리 중"으로 거부한다).
 * 마커 표식이 있다는 사실만으로는 완료로 보지 않는다. 확인 수단은 열거 증명(P3)이다.
 * @param {{enumerate: Function, confirmRevoked: (grantId: string) => Promise<boolean>}} deps
 */
export function createFamilyCompletion({ enumerate, confirmRevoked }) {
  if (typeof enumerate !== "function" || typeof confirmRevoked !== "function") throw new Error("완료 확인 주입이 없다");
  return async function familyComplete({ accountId, clientId, disconnectedAt }) {
    const e = await enumerate({ accountId, clientId });
    if (!e || e.complete !== true || !Array.isArray(e.grants)) return false;
    for (const g of e.grants) {
      if (g.consentedAt !== undefined && g.consentedAt > disconnectedAt) continue; // 해제 뒤 재동의 grant는 범위 밖(보존)
      if ((await confirmRevoked(g.grantId)) !== true) return false;
    }
    return true;
  };
}

// 주입 클라이언트 요구사항(계약 (f) W 정의): Consent 쓰기는 SDK 자동 재시도를 끄고(maxAttempts 1) 1회만 보낸다.
// 실제 클라이언트 생성 옵션은 연결 PR이 maxAttempts: 1로 만든다. 미설정·1이 아닌 숫자는 생성 시 거부하고, 함수(Provider)·retryStrategy는 첫 쓰기 전 await로 판독해 1이 아니거나 판독 불가면 거부한다(fail-closed). 실제 SDK v3 provider 값의 판독은 UNKNOWN이며 연결 PR에서 실측한다.
export function createConsentStore({ client, commands, tableName, now = defaultNow, nowMs = () => Date.now(), syncState, familyComplete, grantTable }) {
  if (!client || typeof client.send !== "function") throw new Error("DynamoDB 클라이언트 주입이 없다");
  if (familyComplete !== undefined && typeof familyComplete !== "function") throw new Error("폐기 완료 확인 주입이 함수가 아니다");
  // 생성 시점에 숫자로 노출된 값은 바로 검사한다. 미설정·숫자 아님·1이 아니면 거부한다(fail-closed).
  // Provider 함수는 생성 시점에 못 읽으므로 첫 쓰기 전에 effectiveAttempts로 await 판독하고 결과를 캐시한다.
  const topAttempts = client.config?.maxAttempts;
  if (topAttempts === undefined) throw new Error("동의 저장소 클라이언트의 maxAttempts가 없다. SDK 자동 재시도를 끈 1회 설정(maxAttempts 1)이 필요하다");
  if (typeof topAttempts === "number" && topAttempts !== 1) throw new Error("동의 저장소 클라이언트는 SDK 자동 재시도를 끄고(maxAttempts 1) 만들어야 한다");
  const strategy = client.config?.retryStrategy;
  if (strategy !== undefined && typeof strategy !== "function" && typeof strategy?.maxAttempts === "number" && strategy.maxAttempts !== 1) {
    throw new Error("동의 저장소 클라이언트의 retryStrategy 재시도 수는 1이어야 한다");
  }
  let clientCheck;
  const verifyClient = () => (clientCheck ??= effectiveAttempts(client));
  if (typeof tableName !== "string" || tableName === "") throw new Error("동의 저장소 테이블 이름이 없다");
  if (typeof now !== "function") throw new Error("시계 주입이 함수가 아니다");

  // 이 인스턴스가 본 가장 큰 시각. 시계가 이보다 작아지면 역행이다(계약 (k), 시계 역전 fail-closed).
  let lastSeen;
  // (f)·(h)·S3 판정 직전에 시계를 읽는다. 동기화 상태 판독이 없거나 "synced"가 아니거나, 값이 숫자가 아니거나, 역행하면 거부한다.
  // 판독이 던지면 UNKNOWN으로 본다. 역행 판정 때 lastSeen을 낮추지 않는다.
  const readClock = () => {
    let state;
    try {
      state = typeof syncState === "function" ? syncState() : undefined;
    } catch {
      return { ok: false, reason: "clock_unknown" };
    }
    if (state !== "synced") return { ok: false, reason: "clock_unknown" };
    const t = now();
    if (!isNumber(t)) return { ok: false, reason: "clock_unknown" };
    if (lastSeen !== undefined && t < lastSeen) return { ok: false, reason: "clock_reversed" };
    lastSeen = t;
    return { ok: true, t };
  };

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

  const api = {
    /**
     * 새 명시 동의를 기록한다. 신선도(f3)는 쓰기 전에 먼저 확인하고, 판정과 기록은 UpdateItem 1회로 한다.
     * 쓰기 결과가 조건 실패이거나 타임아웃·오류면 ConsistentRead로 다시 읽어 구분한다(계약 §10.2 (i)).
     * - 같은 시도(consentRef·consentedAt 일치, 해제 마커 없음 또는 더 이른 마커)가 이미 적용됐으면 멱등 성공.
     * - 그 밖의 조건 실패는 실제 실패("새 동의 기록 안 됨")다. grant를 발급하지 않는다.
     * - 재조회 자체가 실패하면 실제 실패로 본다(fail-closed).
     * @param {object} p
     * @param {string} p.consentRef 이번 핸드오프 nonce 해시(멱등 판정용). 빈 값이면 거부한다.
     * S6(Q-447-1): 해제 마커가 있으면 `familyComplete`가 참일 때만 쓴다. 아니면 "처리 중"(disconnect_in_progress)이나 상태 불명(disconnect_state_unknown)으로 거부한다. 확인한 마커 값은 쓰기 조건에 함께 넣는다.
     * @returns {Promise<{written: true, idempotent: boolean} | {written: false, reason: "stale" | "write_unknown" | "read_failed" | "clock_unknown" | "clock_reversed" | "client_unverified" | "disconnect_in_progress" | "disconnect_state_unknown"}>}
     */
    async record(input) {
      // 새 행을 만들 때 발급 이력이나 동의 행이 읽은 뒤에 바뀌면 둘 다 다시 읽어 제한된 횟수만 다시 한다(RPL-619).
      for (let attempt = 1; attempt <= 3; attempt += 1) {
        const r = await api.recordOnce(input);
        if (r !== RECORD_RETRY) return r;
        await new Promise((resolve) => setTimeout(resolve, conflictDelay(attempt)));
      }
      return { written: false, reason: "contention" };
    },

    /** record()의 한 번 시도. 직접 부르지 않는다. */
    async recordOnce({ accountId, clientId, resource, scope = DEFAULT_SCOPE, consentedAt, consentRef, transactionId }) {
      try { await verifyClient(); } catch { return { written: false, reason: "client_unverified" }; }
      if (!isNumber(consentedAt)) throw new Error("consentedAt은 숫자여야 한다");
      if (typeof consentRef !== "string" || consentRef === "") throw new Error("consentRef가 없다");
      const pk = consentKey(accountId, clientId);
      // 시계 판독(fail-closed): 동기화 불명·역행이면 쓰기 전에 거부한다. 명령을 보내지 않는다.
      const clock = readClock();
      if (!clock.ok) return { written: false, reason: clock.reason };
      // (f3) 경계 포함 거부: consentedAt == now − 70은 거부한다. 쓰기 전이므로 명령을 보내지 않는다.
      if (!(consentedAt > clock.t - CONSENT_FRESHNESS_SECONDS)) return { written: false, reason: "stale" };
      // S6(Q-447-1, 계약 §10.2.a S6 (가)·(나)): 해제 마커가 있으면 범위 안 Grant가 모두 revoked(또는 없음)로 확인된 뒤에만 쓴다.
      // 확인 전이면 "처리 중"으로 거부하고, 상태를 읽지 못하면 거부한다(fail-closed). 마커의 존재만으로 완료를 판단하지 않는다.
      let seen;
      try {
        seen = await readItem(pk);
      } catch {
        return { written: false, reason: "read_failed" };
      }
      // 행을 새로 만들 때만 발급 이력을 본다. 이력 테이블은 운영 조립이 항상 넘긴다(시험용 저장소에는 없을 수 있다).
      let issued;
      if (seen === undefined && typeof grantTable === "string" && grantTable !== "") {
        try {
          issued = await readGrantHistory({ client, commands, tableName: grantTable, accountId, clientId });
        } catch {
          return { written: false, reason: "read_failed" };
        }
      }
      const seenDc = seen?.disconnectedAt;
      if (seenDc !== undefined) {
        if (typeof familyComplete !== "function") return { written: false, reason: "disconnect_state_unknown" };
        let done;
        try {
          done = await familyComplete({ accountId, clientId, disconnectedAt: seenDc });
        } catch {
          return { written: false, reason: "disconnect_state_unknown" };
        }
        if (done !== true) return { written: false, reason: "disconnect_in_progress" };
      }
      // 확인한 마커 값이 쓰기 시점까지 그대로여야 한다. 확인 뒤 새 해제 마커가 생기면 조건 실패로 거부한다(경쟁 fail-closed).
      const dcCondition = seenDc === undefined ? "attribute_not_exists(#dc)" : "#dc = :seenDc";
      // R6: 쓰기 전에 클라이언트 에폭을 올린다. 고정(pin)은 시작 때의 에폭과 같을 때만 성공하므로, 이 순서면 변경 뒤의 고정은 실패한다.
      const vt = newConsentVersion();
      // 재시도 전 신선도 재판정(R8 MINOR): 시계를 다시 읽어 옛 동의가 창을 벗어났으면 거부한다. 거부 사유 문자열을 돌려준다.
      const recheckFreshness = () => {
        const c = readClock();
        if (!c.ok) return c.reason;
        return consentedAt > c.t - CONSENT_FRESHNESS_SECONDS ? null : "stale";
      };
      let outcome;
      try {
        outcome = await writeConsentGenerationRetrying(client, commands, tableName, clientId, clearConsentAbsence(withCarriedGrants(withChangedAt({
          Key: { pk },
          UpdateExpression: "SET #ca = :new, #ttl = :ttl, #aid = :acc, #cid = :cli, #res = :res, #scp = :scp, #cr = :ref, #bt = :true, #vt = :vt",
          ConditionExpression: `(attribute_not_exists(#ca) OR #ca < :new) AND (attribute_not_exists(#dc) OR #dc < :new) AND ${dcCondition}${issued ? " AND attribute_not_exists(#pk)" : ""}`,
          ExpressionAttributeNames: { ...(issued ? { "#pk": "pk" } : {}), "#ca": "consentedAt", "#ttl": "ttl", "#aid": "accountId", "#cid": "clientId", "#res": "resource", "#scp": "scope", "#dc": "disconnectedAt", "#cr": "consentRef", "#bt": "backlinkTracked", "#vt": "consentVersion" },
          ExpressionAttributeValues: { ":new": consentedAt, ":ttl": consentTtl(consentedAt), ":acc": accountId, ":cli": clientId, ":res": resource, ":scp": scope, ":ref": consentRef, ":true": true, ":vt": vt, ...(seenDc === undefined ? {} : { ":seenDc": seenDc }) },
        }, nowMs, transactionId), issued?.history)), recheckFreshness, issued ? [{ ConditionCheck: issued.condition }] : []);
      } catch (err) {
        if (cancellationOf(err?.cause ?? err).tooLarge) logGrantHistory("oauth_grant_history_too_large");
        // 결과 불명(타임아웃 등)은 재조회로 적용 여부를 본다. 세대 전환은 한 트랜잭션이라 동의가 적용됐으면 에폭도 함께 올랐다.
        let item;
        try {
          item = await readItem(pk);
        } catch {
          return { written: false, reason: "read_failed" };
        }
        if (appliedBy(item, { consentRef, consentedAt })) return { written: true, idempotent: true };
        return { written: false, reason: "write_unknown" };
      }
      if (outcome.abort) return { written: false, reason: outcome.abort };
      if (outcome.written) return { written: true, idempotent: false };
      if (outcome.conflict === "extra" || (issued && outcome.conflict === "contention")) return RECORD_RETRY;
      if (outcome.conflict === "consent") {
        // 동의 조건 실패: 같은 시도가 이미 적용됐는지 재조회한다. 아니면 실제 실패(stale)다.
        let item;
        try {
          item = await readItem(pk);
        } catch {
          return { written: false, reason: "read_failed" };
        }
        if (appliedBy(item, { consentRef, consentedAt })) return { written: true, idempotent: true };
        if (issued) return RECORD_RETRY; // 행이 없다고 읽은 뒤에 생겼다
        return { written: false, reason: "stale" };
      }
      return { written: false, reason: "epoch_failed" };
    },

    /**
     * 연결 해제의 마커 단계(계약 (h), Owner 2026-12-14).
     * 마커 = 해제 시각 + O-2(단조 증가). ttl = max(기존 ttl, 해제 + 80초 + W_max), 기록이 없으면 tombstone ttl = 해제 + 8h+90d+10s.
     * DynamoDB에는 max가 없으므로 세 분기(h1 마커만 / h2 마커와 ttl 하한 / h3 tombstone) 중 하나를 쓴다(에폭 증가와 한 TransactWrite).
     * h3 가운데 기록 자체가 없는 경우(h3Absent)는 동의 기록과 발급 이력의 부재를 같은 쓰기의 조건으로 확인하고 그 사실을 함께 남긴다(RPL-619).
     * 발급 이력이 있으면 동의 기록만 사라진 것이므로 확인 기록 없이 h3로 쓴다. 그 해제는 완료가 아니고 재동의도 거부된다.
     * 쓰기 전에 읽은 기존 항목으로 분기를 고르고, 조건 실패 때는 다시 읽어 다시 고른다. 안전한 재시도 상한은 3회이며, 경합으로 3회 안에 끝나지 않으면 unsettled로 실패한다. 확인되지 않은 기존 항목으로는 성공을 돌려주지 않는다(unverified_old_item).
     * 마커 조건 자체가 실패하면 멱등 성공이다(markerWritten:false, ttl은 건드리지 않는다).
     * 이 반환값은 마커 단계 결과다. 해제 성공 전체가 아니다. Family 폐기는 호출자 책임이다.
     * 폐기가 끝나지 않았거나 결과를 모르면 성공을 반환하지 말고 실패한 grantId를 RevokeRetry로 넘긴다(§10.2.a S5).
     * 타임아웃이나 기타 오류는 StorageUnavailableError로 던진다. 같은 요청을 다시 보내면 멱등이다.
     * @param {object} p
     * @param {number} p.disconnectedAt OAuth 시계의 해제 시각
     * 계약 메모(연결 PR 범위, 구현 안 함): 이 마커 다음의 Family 폐기(S4 ②)는 `consentedAt <= :d`(경계값 포함)만 대상으로 한다.
     * 폐기가 끝나기 전 재동의는 "처리 중"으로 거부한다(S6, Q-447-1 결정, 연결 PR에서 구현). 이 함수는 아직 재동의를 막지 않는다.
     * @returns {Promise<{markerOk: boolean, markerWritten: boolean, reason?: "unsettled" | "clock_unknown" | "clock_reversed" | "client_unverified" | "unverified_old_item"}>}
     */
    async disconnect({ accountId, clientId, disconnectedAt, disconnectId }) {
      if (!isNumber(disconnectedAt)) throw new Error("disconnectedAt은 숫자여야 한다");
      // 계약 (h)(ii): 확정된 disconnectId를 마커 SET에 함께 쓴다. 호출자는 매핑을 먼저 확정한 뒤 이 함수를 불러야 한다.
      if (typeof disconnectId !== "string" || disconnectId === "") throw new Error("disconnectId가 없다");
      try { await verifyClient(); } catch { return { markerOk: false, markerWritten: false, reason: "client_unverified" }; }
      const clock = readClock();
      if (!clock.ok) return { markerOk: false, markerWritten: false, reason: clock.reason };
      const pk = consentKey(accountId, clientId);
      const marker = disconnectedAt + CONSENT_DISCONNECT_SKEW_SECONDS;
      const floor = disconnectedAt + DISCONNECT_FLOOR_OFFSET_SECONDS;
      const tomb = disconnectedAt + CONSENT_RETENTION_SECONDS;
      const M = "(attribute_not_exists(#dc) OR #dc < :d)";
      // DynamoDB는 식에서 쓰지 않는 ExpressionAttributeNames·Values 키를 ValidationException으로 거부한다.
      // 그래서 각 분기는 자기 식에서 실제로 쓰는 이름·값만 보낸다(O472-DM01).
      // h3(묘비)만 backlinkTracked를 쓴다. 묘비는 "이 계정·클라이언트의 Grant를 증명하지 못함"이므로 false로 쓴다(O472-M02).
      //   true를 쓰면 백링크 목록이 없는 묘비가 빈 목록(증명된 0개)으로 읽혀 살아 있는 Grant를 놓칠 수 있다.
      const plans = {
        h1: { set: "SET #dc = :d, #did = :id", cond: `${M} AND attribute_exists(#ttl) AND #ttl >= :floor`, names: ["#dc", "#did", "#ttl"], values: { ":d": marker, ":floor": floor, ":id": disconnectId } },
        h2: { set: "SET #dc = :d, #did = :id, #ttl = :floor", cond: `${M} AND attribute_exists(#ttl) AND #ttl < :floor`, names: ["#dc", "#did", "#ttl"], values: { ":d": marker, ":floor": floor, ":id": disconnectId } },
        h3: { set: "SET #dc = :d, #did = :id, #ttl = :tomb, #bt = :false", cond: `${M} AND attribute_not_exists(#ttl)`, names: ["#dc", "#did", "#ttl", "#bt"], values: { ":d": marker, ":tomb": tomb, ":id": disconnectId, ":false": false } },
        // 연결 해제 뒤 재연결 문제(RPL-619): 기록 부재를 읽은 것만으로는 부족하다. 조건식이 쓰는 순간의 동의 기록과 발급 이력의 부재를 확인할 때만 표시를 남긴다.
        //   동의가 먼저 저장되면 조건이 실패하고, 다시 읽어 다른 분기를 고른다. 표시 없는 h3 묘비의 뜻은 바뀌지 않는다.
        h3Absent: { set: "SET #dc = :d, #did = :id, #ttl = :tomb, #bt = :false, #ab = :true", cond: "attribute_not_exists(#pk)", names: ["#pk", "#dc", "#did", "#ttl", "#bt", "#ab"], values: { ":d": marker, ":tomb": tomb, ":id": disconnectId, ":false": false, ":true": true } },
      };
      const ALL_DISCONNECT_NAMES = { "#pk": "pk", "#ab": CONSENT_ABSENT_FIELD, "#dc": "disconnectedAt", "#did": "disconnectId", "#ttl": "ttl", "#bt": "backlinkTracked", "#vt": "consentVersion" };
      // R6: 해제도 동의 버전 토큰을 바꾼다(고정된 버전과 달라져 발급이 실패하게 한다). 에폭은 쓰기 전에 올린다.
      const vt = newConsentVersion();
      for (const p of Object.values(plans)) {
        p.set = `${p.set}, #vt = :vt`;
        p.names = [...p.names, "#vt"];
        p.values = { ...p.values, ":vt": vt };
      }
      // 세대 전환(RPL-448 R7 MAJOR-01): 에폭 증가와 마커 쓰기를 한 트랜잭션으로 한다. 분기는 쓰기 전에 현재 기록을 읽어 고른다.
      // 트랜잭션은 ALL_OLD를 주지 않으므로, 동의 조건이 실패하면 다시 읽고 다시 판정한다(최대 3회).
      // 발급 이력 테이블을 모르면 부재를 확인할 수 없다. 확인 기록을 남기지 않는다(fail-closed).
      let canConfirmAbsence = typeof grantTable === "string" && grantTable !== "";
      for (let attempt = 1; attempt <= 3; attempt += 1) {
        const old = normalizeOldItem(await readItem(pk));
        if (!old.ok) return { markerOk: false, markerWritten: false, reason: "unverified_old_item" };
        if (!markerPasses(old.item, marker)) return { markerOk: true, markerWritten: false }; // 같거나 더 늦은 마커(확인된 값): 멱등 성공
        const branch = chooseDisconnectBranch(old.item, floor, canConfirmAbsence);
        const plan = plans[branch];
        const checks = branch !== "h3Absent" ? [] : [{ ConditionCheck: {
          TableName: grantTable, Key: { pk: grantHistoryKey(accountId, clientId) },
          ConditionExpression: "attribute_not_exists(#pk)", ExpressionAttributeNames: { "#pk": "pk" },
        } }];
        const outcome = await writeConsentGeneration(client, commands, tableName, clientId, withChangedAt({
          Key: { pk },
          UpdateExpression: plan.set,
          ConditionExpression: plan.cond,
          ExpressionAttributeNames: Object.fromEntries(plan.names.map((n) => [n, ALL_DISCONNECT_NAMES[n]])),
          ExpressionAttributeValues: plan.values,
        }, nowMs), undefined, checks);
        if (outcome.written) return { markerOk: true, markerWritten: true };
        if (outcome.conflict === "extra") canConfirmAbsence = false; // 발급 이력이 있다
      }
      return { markerOk: false, markerWritten: false, reason: "unsettled" };
    },

    /** 판정용 조회(ConsistentRead). */
    async get({ accountId, clientId }) {
      return readItem(consentKey(accountId, clientId));
    },

    /**
     * 인가 트랜잭션의 시작 시각을 묶는다(O472-M01, D6). 최초 /authorize에서만 부른다. 이미 있으면 바꾸지 않는다(create-if-absent).
     * 새 요청은 새 cid를 받으므로 옛 기록을 대체하지 않는다.
     * @returns {Promise<{recorded: boolean}>}
     */
    async markAuthorizationStart({ transactionId, clientId, startedAt, expiresIn }) {
      const pk = authTxKey(transactionId);
      if (typeof clientId !== "string" || clientId === "") throw new Error("인가 시작 기록에는 클라이언트 식별자가 필요하다");
      // R6 앵커: 시작 시점의 클라이언트 에폭을 묶는다. 이후 그 클라이언트의 동의·해제 변경이 있으면 고정이 실패한다(시간 비교를 쓰지 않는다).
      const epochAtStart = await readClientEpochAt(client, commands, tableName, clientId);
      if (!isNumber(startedAt)) throw new Error("인가 시작 시각은 숫자여야 한다");
      if (!isNumber(expiresIn) || expiresIn <= 0) throw new Error("인가 시작 기록에는 양의 만료 시간이 필요하다");
      // 쓰기 직전 시계 판독. 정상이 아니면 기록하지 않고 저장 실패와 같은 방식으로 시작을 거부한다.
      const clk = readClock();
      if (!clk.ok) throw new StorageUnavailableError(new Error(clk.reason));
      try {
        await client.send(new commands.UpdateCommand({
          TableName: tableName,
          Key: { pk },
          // expiresAt은 논리 만료(조건식에서 검사)다. ttl은 물리 삭제를 돕는 보조 장치일 뿐이다(R5-M02).
          UpdateExpression: "SET #st = :st, #ttl = :ttl, #ex = :ex, #ea = :ea, #sm = :sm",
          ConditionExpression: "attribute_not_exists(#pk)",
          ExpressionAttributeNames: { "#pk": "pk", "#st": "startedAt", "#ttl": "ttl", "#ex": "expiresAt", "#ea": "epochAtStart", "#sm": "startedAtMs" },
          ExpressionAttributeValues: { ":st": startedAt, ":ttl": startedAt + expiresIn, ":ex": startedAt + expiresIn, ":ea": epochAtStart, ":sm": nowMs() },
        }));
      } catch (err) {
        if (err?.name === "ConditionalCheckFailedException") return { recorded: false };
        throw new StorageUnavailableError(err);
      }
      return { recorded: true };
    },

    /** 인가 트랜잭션을 읽는다(ConsistentRead). 시작 기록이 없으면(만료 포함) undefined다. */
    /** O472-R15-M01: 클라이언트 에폭을 강한 일관성으로 읽는다(없으면 0). 재사용 판정의 스냅샷과 발급 조건에 쓴다. */
    async readClientEpoch(clientId) {
      return readClientEpochAt(client, commands, tableName, clientId);
    },

    async getAuthorizationTransaction(transactionId) {
      const item = await readItem(authTxKey(transactionId));
      if (!item || !isNumber(item.startedAt)) return undefined;
      // expiresAt이 없는 옛 기록은 0으로 본다(만료 취급, fail-closed).
      const bound = typeof item.boundRef === "string" && isNumber(item.boundAt) && typeof item.boundVersion === "string"
        ? { consentRef: item.boundRef, consentedAt: item.boundAt, version: item.boundVersion }
        : undefined;
      return {
        startedAt: item.startedAt,
        startedAtMs: startedAtMsOf(item),
        epochAtStart: isNumber(item.epochAtStart) ? item.epochAtStart : undefined,
        expiresAt: isNumber(item.expiresAt) ? item.expiresAt : 0,
        closedAt: isNumber(item.closedAt) ? item.closedAt : undefined,
        issuedAt: isNumber(item.issuedAt) ? item.issuedAt : undefined,
        bound,
        // 재개 트랜잭션(R5-m1 (ii))의 결합 정보. 옛 트랜잭션에는 없다.
        parentCid: typeof item.parentCid === "string" ? item.parentCid : undefined,
        loginUid: typeof item.loginUid === "string" ? item.loginUid : undefined,
        accountId: typeof item.accountId === "string" ? item.accountId : undefined,
        clientId: typeof item.clientId === "string" ? item.clientId : undefined,
        resource: typeof item.resource === "string" ? item.resource : undefined,
        scope: typeof item.scope === "string" ? item.scope : undefined,
      };
    },

    /**
     * 트랜잭션의 동의 식별값(consentRef + consentedAt)을 한 번 고정한다(R5-M01). 이미 고정돼 있으면 바꾸지 않는다.
     * 인가 시작 시점에는 계정을 모르므로, 계정이 확정되는 첫 판정에서 고정한다. 조건: 열려 있고 만료 전이고 아직 고정 전.
     * @returns {Promise<{pinned: boolean}>}
     */
    async pinAuthorizationBinding({ transactionId, accountId, clientId, consentRef, consentedAt, version, epochAtStart, selfTxId = transactionId }) {
      if (typeof consentRef !== "string" || consentRef === "") throw new Error("고정할 동의 식별값이 없다");
      if (!isNumber(consentedAt)) throw new Error("고정할 동의 시각이 숫자여야 한다");
      // 쓰기 직전 시계를 다시 읽는다(R6-M02). 읽을 수 없으면 고정하지 않는다(fail-closed).
      const clk = readClock();
      if (!clk.ok) return { pinned: false, reason: clk.reason };
      const at = clk.t;
      if (typeof version !== "string" || version === "") throw new Error("고정할 동의 버전이 없다");
      if (!isNumber(epochAtStart)) throw new Error("고정에는 시작 에폭이 필요하다");
      try {
        // 한 트랜잭션에서 (1) 에폭이 시작 때와 같고 (2) 동의 기록이 이 식별값·버전이며 (3) 트랜잭션이 미고정·열림·미발급·미만료일 때만 고정한다.
        // 세 조건 중 하나라도 실패하면 아무것도 쓰지 않는다. 호출자 검사에 기대지 않는다(R6).
        // 사용자별 변경 표식(RPL-447 B-PQ): 이 기록이 인가 시작 뒤에 바뀌었으면 고정하지 않는다. 시작 시각을 저장소에서 읽는다.
      let startedAt;
      try {
        startedAt = startedAtMsOf((await client.send(new commands.GetCommand({ TableName: tableName, Key: { pk: authTxKey(transactionId) }, ConsistentRead: true })))?.Item);
      } catch (err) {
        throw new StorageUnavailableError(err);
      }
      if (!isNumber(startedAt)) return { pinned: false };
      const epochCond = epochAtStart === 0 ? "(attribute_not_exists(#ep) OR #ep = :ea)" : "#ep = :ea";
        await client.send(new commands.TransactWriteCommand({
          TransactItems: [
            { ConditionCheck: { TableName: tableName, Key: { pk: clientEpochKey(clientId) }, ConditionExpression: epochCond, ExpressionAttributeNames: { "#ep": "epoch" }, ExpressionAttributeValues: { ":ea": epochAtStart } } },
            { ConditionCheck: { TableName: tableName, Key: { pk: consentKey(accountId, clientId) }, ConditionExpression: `${CONSENT_IDENTITY_CONDITION} AND (attribute_not_exists(#chg) OR #chg < :st OR #cby = :tx)`, ExpressionAttributeNames: { ...CONSENT_IDENTITY_NAMES, "#chg": CHANGED_AT_ATTR, "#cby": "changedBy" }, ExpressionAttributeValues: { ":cr": consentRef, ":ca": consentedAt, ":vt": version, ":st": changeCutoffMs(startedAt), ":tx": selfTxId } } },
            { Update: {
              TableName: tableName,
              Key: { pk: authTxKey(transactionId) },
              UpdateExpression: "SET #br = :r, #ba = :a, #bv = :vt",
              ConditionExpression: "attribute_exists(#pk) AND attribute_not_exists(#cl) AND attribute_not_exists(#is) AND attribute_not_exists(#br) AND #ex > :at",
              ExpressionAttributeNames: { "#pk": "pk", "#cl": "closedAt", "#is": "issuedAt", "#br": "boundRef", "#ba": "boundAt", "#bv": "boundVersion", "#ex": "expiresAt" },
              ExpressionAttributeValues: { ":r": consentRef, ":a": consentedAt, ":vt": version, ":at": at },
            } },
          ],
        }));
      } catch (err) {
        if (err?.name === "TransactionCanceledException" || err?.name === "ConditionalCheckFailedException") return { pinned: false };
        throw new StorageUnavailableError(err);
      }
      return { pinned: true };
    },

    /**
     * 트랜잭션을 발급 불가 상태로 원자적으로 닫는다(D7). 재동의 필요 판정 직후 부른다.
     * 시작 기록이 없거나(만료) 이미 닫혔으면 {closed:false}다. 동시 요청 중 하나만 닫힌다.
     * @returns {Promise<{closed: boolean}>}
     */
    async closeAuthorizationTransaction({ transactionId }) {
      // 쓰기 직전 시계를 다시 읽는다(R6-M02). 읽을 수 없으면 닫지 않는다(fail-closed).
      const clk = readClock();
      if (!clk.ok) return { closed: false, reason: clk.reason };
      const at = clk.t;
      try {
        await client.send(new commands.UpdateCommand({
          TableName: tableName,
          Key: { pk: authTxKey(transactionId) },
          UpdateExpression: "SET #cl = :at",
          // 발급이 먼저 확정됐으면(issuedAt) 닫지 못한다(F110-M01: 발급과 종료는 배타적이다).
          // 만료됐거나 발급됐으면 닫지 못한다(R5-M02, F110-M01).
          ConditionExpression: "attribute_exists(#pk) AND attribute_not_exists(#cl) AND attribute_not_exists(#is) AND #ex > :at",
          ExpressionAttributeNames: { "#pk": "pk", "#cl": "closedAt", "#is": "issuedAt", "#ex": "expiresAt" },
          ExpressionAttributeValues: { ":at": at },
        }));
      } catch (err) {
        if (err?.name === "ConditionalCheckFailedException") return { closed: false };
        throw new StorageUnavailableError(err);
      }
      return { closed: true };
    },

    /**
     * Grant 발급 권한을 조건부로 확정한다(F110-M01). 읽은 뒤 따로 쓰지 않는다.
     * 닫히지 않았고 아직 발급되지 않은 트랜잭션에서만 성공한다. 닫기와 같은 항목의 조건이라 둘 중 하나만 이긴다.
     * @returns {Promise<{issued: boolean}>}
     */
    async claimAuthorizationIssue({ transactionId, accountId, clientId, bound }) {
      if (!bound || typeof bound.consentRef !== "string" || !isNumber(bound.consentedAt) || typeof bound.version !== "string") throw new Error("발급에는 고정된 동의 식별값과 버전이 필요하다");
      // 쓰기 직전 시계를 다시 읽는다(R6-M02). 읽을 수 없으면 예약하지 않는다(fail-closed).
      const clk = readClock();
      if (!clk.ok) return { issued: false, reason: clk.reason };
      const at = clk.t;
      try {
        // 예약(issuedAt 쓰기)과 기록 확인을 한 트랜잭션에서 한다. 동의 기록이 고정된 버전과 다르거나 해제됐으면 예약하지 않는다(R6).
        // 여기서 쓰는 issuedAt은 "발급 예약"이다. 실제 Grant 저장이 성공해야 발급이 확정된다(호출자 주석 참조).
        await client.send(new commands.TransactWriteCommand({
          TransactItems: [
            { ConditionCheck: { TableName: tableName, Key: { pk: consentKey(accountId, clientId) }, ConditionExpression: CONSENT_IDENTITY_CONDITION, ExpressionAttributeNames: CONSENT_IDENTITY_NAMES, ExpressionAttributeValues: { ":cr": bound.consentRef, ":ca": bound.consentedAt, ":vt": bound.version } } },
            { Update: {
              TableName: tableName,
              Key: { pk: authTxKey(transactionId) },
              UpdateExpression: "SET #is = :at",
              ConditionExpression: "attribute_exists(#pk) AND attribute_not_exists(#cl) AND attribute_not_exists(#is) AND #br = :r AND #ba = :a AND #bv = :vt AND #ex > :at",
              ExpressionAttributeNames: { "#pk": "pk", "#cl": "closedAt", "#is": "issuedAt", "#br": "boundRef", "#ba": "boundAt", "#bv": "boundVersion", "#ex": "expiresAt" },
              ExpressionAttributeValues: { ":at": at, ":r": bound.consentRef, ":a": bound.consentedAt, ":vt": bound.version },
            } },
          ],
        }));
      } catch (err) {
        if (err?.name === "TransactionCanceledException" || err?.name === "ConditionalCheckFailedException") return { issued: false };
        throw new StorageUnavailableError(err);
      }
      return { issued: true };
    },

    /**
     * Grant 발급 트랜잭션(TransactWriteItems)에 넣을 Consent ConditionCheck 항목을 만든다(계약 §10.2.a S3).
     * 조건: consentedAt 존재, consentedAt > now − 8시간, disconnectedAt 없음 또는 < consentedAt,
     * consentRef = :boundRef 그리고 consentedAt = :boundAt(인가 요청에 결합된 동의, 계약 S3·동의 결합).
     * 시계 판독이 실패하면 식을 만들지 않고 던진다(fail-closed).
     * 모듈은 식만 만든다. 실제 TransactWrite 연결은 연결 PR 범위다.
     * 계약 메모(연결 PR 범위, 구현 안 함): 폐기가 끝나기 전 재동의는 "처리 중"으로 거부한다(Q-447-1 결정). 이 함수는 재동의를 막지 않는다.
     * @param {object} p
     * @param {string} p.consentRef 인가 요청이 근거로 삼은 동의의 consentRef
     * @param {number} p.consentedAt 인가 요청이 근거로 삼은 동의의 consentedAt
     * @returns {{ConditionCheck: object}}
     */
    grantConditionCheck({ accountId, clientId, consentRef, consentedAt }) {
      if (typeof consentRef !== "string" || consentRef === "") throw new Error("S3 결합 consentRef가 없다");
      if (!isNumber(consentedAt)) throw new Error("S3 결합 consentedAt은 숫자여야 한다");
      const clock = readClock();
      if (!clock.ok) throw new Error(`S3 판정 거부: ${clock.reason}`);
      return {
        ConditionCheck: {
          TableName: tableName,
          Key: { pk: consentKey(accountId, clientId) },
          ConditionExpression: "attribute_exists(#ca) AND #ca > :lowerR AND (attribute_not_exists(#dc) OR #dc < #ca) AND #cr = :boundRef AND #ca = :boundAt",
          ExpressionAttributeNames: { "#ca": "consentedAt", "#dc": "disconnectedAt", "#cr": "consentRef" },
          ExpressionAttributeValues: {
            ":lowerR": clock.t - CONSENT_REUSE_WINDOW_SECONDS,
            ":boundRef": consentRef,
            ":boundAt": consentedAt,
          },
        },
      };
    },
  };
  return api;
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
 * @param {number|null} [opts.documentScopesSince=null] 문서 권한 기준 시각. null이면 꺼짐이고 문서 권한이 든 요청은 무효다.
 * @param {boolean} [opts.forReuse=false] true면 AS 세션 재사용(R 8시간 적용). refresh 판정은 false다.
 * @returns {boolean}
 */
export function isValidConsent(record, status, { now, accountId, clientId, resource, scope = DEFAULT_SCOPE, forReuse = false, documentScopesSince = null, documentScopes = false }) {
  if (!record || typeof record !== "object") return false;
  if (!isNumber(record.consentedAt)) return false; // tombstone 포함
  if (record.accountId !== accountId || record.clientId !== clientId || record.resource !== resource) return false;
  if (!consentCovers(record, scope, documentScopesSince, documentScopes)) return false;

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
