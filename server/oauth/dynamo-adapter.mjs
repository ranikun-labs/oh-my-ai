// oidc-provider Adapter의 DynamoDB 구현 (RPL-448, 계약 §4.3·§4.7).
//
// 해시 규칙:
//   - 해시 대상 모델은 AccessToken · RefreshToken · AuthorizationCode 뿐이다.
//   - 저장 키 pk = "<Model>#" + sha256hex(원문). 원문으로 조회하는 경로는 없다.
//   - payload.jti(원문과 같은 값)는 저장 전에 해시로 치환한다. find는 호출 인자의 원문을 jti로 복원해 반환한다.
//   - Session·Grant·Interaction 등은 원문 키를 유지한다. findByUid/findByUserCode는 해시 모델에서 막는다.
//
// 읽기: 모든 GetCommand는 ConsistentRead: true. GSI 질의는 강한 일관성을 쓸 수 없으므로, 새 요청의 거부는 GSI 결과에 기대지 않는다.
//   폐기 여부는 grant 레코드(기본 테이블, 강한 일관성)의 revoked 표시로 판정한다.
//
// 폐기 순서(§4.7 "폐기", d):
//   1) grant 레코드에 revoked 표시를 조건부 쓰기로 확정한다(기본 테이블, GSI 미사용).
//   2) 그다음 같은 grantId의 토큰을 정리한다(GSI 질의 후 삭제).
//   2)가 실패해도 1)이 끝났으므로 남은 토큰은 검증에서 거부된다. 정리 실패는 RevokeRetry 표식으로 남긴다(재시도 대상, 재시도에만 기대지 않는다).
//
// 회전 원자성(§4.3 5단계, b): oidc-provider는 이전 RT를 소비한 뒤 새 RT를 저장한다.
//   이 순서를 AsyncLocalStorage 요청 범위로 묶는다. 요청 안에서 RT consume은 바로 쓰지 않고 보류하고,
//   같은 요청의 새 RT 저장 시 [이전 RT 소비 조건, 새 RT 쓰기, grant 미폐기 확인]을 한 번의 TransactWriteItems로 수행한다.
//   runInRotationScope로 감싸지 않은 호출은 consume을 즉시 조건부 쓰기로 수행한다(같은 경쟁 규칙, 원자성만 약함).
//
// 수명: 회전된 RT의 expiresAt은 iiat + 절대 수명(90일)을 넘지 않는다. 회전마다 90일로 다시 늘리지 않는다.
//
// AWS 클라이언트는 주입한다. client.send(command), commands = { GetCommand, PutCommand, UpdateCommand, DeleteCommand, QueryCommand, TransactWriteCommand }.
import crypto from "node:crypto";
import { logRefusal, OAUTH_TOKEN_EVENT } from "./refusal-log.mjs";
import { AsyncLocalStorage } from "node:async_hooks";
import { errors } from "oidc-provider";

const DAY = 24 * 60 * 60;
export const REFRESH_ABSOLUTE_SECONDS = 90 * DAY;

// RevokeRetry 표식(RPL-448 Lane C). 키는 RevokeRetry#<grantId>이고, grantId는 retryGrantId 속성에 둔다.
// grantId 속성을 쓰지 않는 이유: grantId-index 질의(정리 경로)에 표식이 섞이면 정리 중 표식이 먼저 지워져 재시도 기록이 사라진다.
export const REVOKE_RETRY_BASE_SECONDS = 60;
export const REVOKE_RETRY_CAP_SECONDS = 60 * 60;
// 표식 TTL은 폐기가 확정(revoked)된 뒤 토큰 정리만 남았을 때만 붙인다. 폐기 미확정 표식에는 TTL을 두지 않는다(RPL-448 보존 규칙).
export const REVOKE_RETRY_TTL_SECONDS = 7 * DAY;
// 이 시도 횟수에 닿으면 revoke_retry_stuck 경보를 한 번 남긴다(drain 옵션 stuckAttempts로 바꿀 수 있다).
export const REVOKE_RETRY_STUCK_ATTEMPTS = 5;
// 예약 발견용 sparse GSI(계약 §17.2.c.1). 표식에만 retryPending 을 둔다. 표식을 지우면 색인에서도 빠진다.
export const REVOKE_RETRY_INDEX = "revoke-retry-index";
export const REVOKE_RETRY_PENDING = "1";
// 실행 예산(쓰기 속도·실행 시간) 초과. 실패로 세지 않고 호출자가 남은 후보를 다음 실행으로 미룬다.
export class RunBudgetExceeded extends Error {
  constructor(message = "실행 예산 초과") {
    super(message);
    this.name = "RunBudgetExceeded";
  }
}
const WRITE_COMMAND_KEYS = ["PutCommand", "UpdateCommand", "DeleteCommand", "TransactWriteCommand"];
// 쓰기 판별은 주입받은 명령 클래스와 instanceof 로 한다. 클래스 이름 문자열에는 기대지 않는다.
const isReadCommand = (commands, command) => ["GetCommand", "QueryCommand"].some((k) => typeof commands?.[k] === "function" && command instanceof commands[k]);
const isWriteCommand = (commands, command) => WRITE_COMMAND_KEYS.some((k) => typeof commands?.[k] === "function" && command instanceof commands[k]);
// 스로틀 오류(어댑터가 StorageUnavailableError로 감싼 것 포함)인지 본다. 권한 거부 등 다른 이유로 감싼 읽기 실패는 스로틀이 아니다.
export const isThrottleLike = (err) => isThrottle(err?.name) || isThrottle(err?.cause?.name);
// 로그와 표식에 남기는 오류 이름. 원문이 섞이지 않게 이름 모양만 받는다.
export function errorNameOf(err) {
  const name = err?.cause?.name ?? err?.name;
  return typeof name === "string" && /^[A-Za-z0-9_.]{1,64}$/.test(name) ? name : "unknown";
}
export const revokeRetryPk = (grantId) => `RevokeRetry#${grantId}`;
export const HASHED_MODELS = Object.freeze(new Set(["AccessToken", "RefreshToken", "AuthorizationCode"]));
export const KIND_BY_MODEL = Object.freeze({
  AccessToken: "mcp-access",
  RefreshToken: "mcp-refresh",
  AuthorizationCode: "mcp-code",
});
/** 평범한 객체·배열 안의 undefined 속성을 제거한다(배열 원소는 그대로 둔다). 다른 값(Date 등)은 건드리지 않는다. */
function dropUndefined(v) {
  if (Array.isArray(v)) return v.map((x) => (x && typeof x === "object" ? dropUndefined(x) : x));
  if (v !== null && typeof v === "object" && Object.getPrototypeOf(v) === Object.prototype) {
    const out = {};
    for (const [k, x] of Object.entries(v)) if (x !== undefined) out[k] = x !== null && typeof x === "object" ? dropUndefined(x) : x;
    return out;
  }
  return v;
}
const TOP_LEVEL_FIELDS = ["accountId", "clientId", "grantId", "resource", "scope"];
const rotationScope = new AsyncLocalStorage();
// Grant 발급 요청이 검증한 동의의 결합값({consentRef, consentedAt}). consent-flow가 grant.save()를 이 범위 안에서 부른다.
// 백링크는 이 값이 기록과 같을 때만 연결한다(RPL-448 O472-M01). 범위 밖의 Grant 쓰기는 백링크 단계에서 거부된다.
export const grantConsentScope = new AsyncLocalStorage();
// O472-R15-M01: 인가 한 요청 안에서 "고정한 동의 버전·클라이언트 에폭"을 발급 쓰기까지 넘긴다(계약 §10.2.c-4).
// 키는 accountId·clientId다. 요청마다 Map을 새로 만들고(assemble의 핸들러 래퍼), 재사용 판정과 고정 지점이 값을 채운다.
export const issuanceSnapshotScope = new AsyncLocalStorage();
export const issuanceKey = (accountId, clientId) => `${accountId}\n${clientId}`;

/** 요청 하나의 회전 범위를 연다. 서버 콜백을 이 함수로 감싼다. */
export function runInRotationScope(fn) {
  return rotationScope.run({ pendingConsume: null }, fn);
}

// /revoke 요청 범위. 이 범위에서는 grant 레코드를 폐기 표시하지 않는다(#100 §10.2: 제시된 토큰 1개만 폐기).
// oidc-provider의 revoke 헬퍼는 토큰 1개를 지운 뒤에도 같은 grantId로 revokeByGrantId를 부른다. 그대로 두면 grant 전체가 죽는다.
const revocationScope = new AsyncLocalStorage();
// O472-R13-M02: /revoke 한 요청이 따라갈 수 있는 후속 RT 홉 수. 넘으면 커서를 남기고 다시 시도하게 한다.
const REVOKE_HOP_BUDGET = 64;
// O472-R16-G02: 후속을 알 수 없는 소비 RT(legacy). 같은 grant의 다른 사슬을 지우지 않고 재시도 가능한 오류로 닫는다.
const unverifiableChain = () => new StorageUnavailableError(new Error("chain tail not verifiable: consumed RT without successor; intent kept"));
export function runInRevocationScope(fn) {
  return revocationScope.run(true, fn);
}

export function sha256Hex(value) {
  return crypto.createHash("sha256").update(String(value), "utf8").digest("hex");
}

/** 저장 키. 해시 대상 모델은 원문 대신 sha256(원문)을 쓴다. */
export function pkFor(model, id) {
  return HASHED_MODELS.has(model) ? `${model}#${sha256Hex(id)}` : `${model}#${id}`;
}

/**
 * 발급 이력 키(RPL-619). Grant와 같은 테이블에 (계정, 클라이언트)마다 하나를 둔다.
 * 동의 기록이 사라져도 "Grant를 발급한 적이 있다"는 사실이 남는다. 해제는 이 항목이 없을 때만 연결 이력이 없다고 본다.
 */
export function grantHistoryKey(accountId, clientId) {
  for (const v of [accountId, clientId]) {
    if (typeof v !== "string" || v === "" || v.includes("#")) throw new Error("발급 이력 키에는 '#'이 없는 accountId와 clientId가 필요하다");
  }
  return `GrantHistory#${accountId}#${clientId}`;
}

const isPlainMap = (v) => v !== null && typeof v === "object" && !Array.isArray(v) && !(v instanceof Set) && !(v instanceof Map);

/**
 * 발급 이력의 형식을 확인한다(계약 §10.2.a, DEC-183). grants는 grantId → 그 Grant의 ttl, version은 쓸 때마다 바뀌는 무작위 값이다.
 * 어긋나거나 목록이 비었으면 null이다. 호출자는 "권한 없음"으로 읽지 않고 쓰기를 멈춘다(fail-closed).
 */
export function parseGrantHistory(item) {
  if (!isPlainMap(item) || !Number.isFinite(item.ttl) || typeof item.version !== "string" || item.version === "" || !isPlainMap(item.grants)) return null;
  const entries = Object.entries(item.grants);
  if (entries.length === 0 || !entries.every(([id, ttl]) => id !== "" && Number.isFinite(ttl))) return null;
  return { grants: new Map(entries), version: item.version, ttl: item.ttl };
}

// 운영자가 원인을 구분하게 고정 코드만 남긴다. 식별자·목록·오류 원문은 넣지 않는다.
export function logGrantHistory(event) {
  try { console.log(JSON.stringify({ level: "error", event })); } catch { /* 기록 실패가 응답을 바꾸지 않는다 */ }
}

/** 취소된 트랜잭션의 분류. 어느 경우든 아무것도 쓰이지 않았다. */
export function cancellationOf(err) {
  const codes = err?.name === "TransactionCanceledException" ? (err.CancellationReasons ?? []).map((r) => r?.Code) : [];
  return {
    conditionFailedAt: codes.flatMap((c, i) => (c === "ConditionalCheckFailed" ? [i] : [])),
    // 다른 트랜잭션과 겹치기만 했다. 다시 읽어 다시 보낼 수 있다.
    onlyConflict: codes.includes("TransactionConflict") && codes.every((c) => c === undefined || c === "None" || c === "TransactionConflict"),
    // 항목 크기 한도(400KB) 초과. 다시 보내도 풀리지 않는다.
    tooLarge: codes.includes("ItemSizeLimitExceeded")
      || (codes.includes("ValidationError") && (err.CancellationReasons ?? []).some((r) => /item size/i.test(r?.Message ?? "")))
      || (err?.name === "ValidationException" && /item size/i.test(err?.message ?? "")),
  };
}

/** 짧은 무작위 대기(ms). 겹친 요청이 같은 시점에 다시 부딪히지 않게 한다. */
export const conflictDelay = (attempt, random = Math.random) => Math.floor(random() * Math.min(GRANT_ISSUE_CAP_MS, GRANT_ISSUE_BASE_MS * 2 ** attempt));

/**
 * 발급 이력을 읽는다(ConsistentRead). history는 이력이 없으면 undefined다.
 * condition은 "읽은 상태가 쓰는 순간에도 같다"는 조건이다. 같은 초의 발급은 ttl이 같을 수 있으므로 version만 비교한다.
 * 읽지 못하거나 형식이 틀리면 StorageUnavailableError를 던진다.
 */
export async function readGrantHistory({ client, commands, tableName, accountId, clientId }) {
  const Key = { pk: grantHistoryKey(accountId, clientId) };
  let item;
  try {
    item = (await client.send(new commands.GetCommand({ TableName: tableName, Key, ConsistentRead: true })))?.Item;
  } catch (err) {
    throw new StorageUnavailableError(err);
  }
  if (item === undefined) {
    return { history: undefined, condition: { TableName: tableName, Key, ConditionExpression: "attribute_not_exists(#pk)", ExpressionAttributeNames: { "#pk": "pk" } } };
  }
  const history = parseGrantHistory(item);
  if (history === null) {
    logGrantHistory("oauth_grant_history_invalid");
    throw new StorageUnavailableError(new Error("발급 이력을 읽을 수 없다"));
  }
  return { history, condition: { TableName: tableName, Key, ConditionExpression: "#ver = :ver", ExpressionAttributeNames: { "#ver": "version" }, ExpressionAttributeValues: { ":ver": history.version } } };
}

/** 새 Grant를 더한 이력 쓰기. 만료가 확실히 지난 항목(now > 값 + O-2)만 뺀다. 개수·크기·폐기 여부로는 빼지 않는다. ttl은 줄지 않는다. */
function grantHistoryUpdate({ history, condition }, { accountId, clientId, grantId, ttl, now }) {
  const grants = new Map([...(history?.grants ?? [])].filter(([, until]) => !(now > until + DEFAULT_CLOCK_SKEW_SECONDS)));
  grants.set(grantId, Math.max(ttl, history?.grants.get(grantId) ?? ttl));
  return { Update: {
    ...condition,
    UpdateExpression: "SET #m = :m, #acc = :acc, #cli = :cli, #gr = :gr, #ver = :nv, #ttl = :ttl",
    ExpressionAttributeNames: { ...condition.ExpressionAttributeNames, "#m": "model", "#acc": "accountId", "#cli": "clientId", "#gr": "grants", "#ver": "version", "#ttl": "ttl" },
    ExpressionAttributeValues: { ...condition.ExpressionAttributeValues, ":m": "GrantHistory", ":acc": accountId, ":cli": clientId,
      ":gr": Object.fromEntries(grants), ":nv": crypto.randomBytes(16).toString("base64url"), ":ttl": Math.max(ttl, history?.ttl ?? ttl) },
  } };
}

// 같은 계정·클라이언트의 동시 발급은 같은 이력 항목에서 만난다. 조건 실패·충돌로 취소된 쓰기는 아무것도 남기지 않으므로 다시 읽어 다시 보낸다.
const GRANT_ISSUE_ATTEMPTS = 10;
const GRANT_ISSUE_BASE_MS = 20;
const GRANT_ISSUE_CAP_MS = 320;

// oidc-provider의 InvalidGrant를 상속한다. 던지면 HTTP 400 invalid_grant로 응답한다.
export class ConsumeConflictError extends errors.InvalidGrant {
  constructor() {
    super({ detail: "이미 소비된 항목이다" });
  }
}

// O-2(시계 오차 허용값)는 계약 §16에서 아직 결정되지 않았다. 결정 전까지 0을 쓴다. 정리(TTL) 시점에만 영향을 준다.
export const DEFAULT_CLOCK_SKEW_SECONDS = 10; // TTL 정리용 여유(C5). 판정(expiresAt 비교)에는 쓰지 않는다.

export function createDynamoAdapterFactory({
  client, commands, tableName, now = () => Math.floor(Date.now() / 1000), clockSkewSeconds = DEFAULT_CLOCK_SKEW_SECONDS,
  retry = {}, grantBacklink = null, grantSeal = null, issueGuard = null,
}) {
  if (grantBacklink !== null && typeof grantBacklink !== "function") throw new Error("grantBacklink는 함수여야 한다");
  if (grantSeal !== null && typeof grantSeal !== "function") throw new Error("grantSeal은 함수여야 한다");
  const retryOptions = { sleep: realSleep, random: Math.random, ...DEFAULT_RETRY, ...retry };
  if (!Number.isInteger(retryOptions.attempts) || retryOptions.attempts < 1) {
    throw new Error("retry.attempts는 1 이상의 정수여야 한다");
  }
  if (!client || typeof client.send !== "function") throw new Error("DynamoDB 클라이언트 주입이 없다");
  for (const name of ["GetCommand", "PutCommand", "UpdateCommand", "DeleteCommand", "QueryCommand", "TransactWriteCommand"]) {
    if (typeof commands?.[name] !== "function") throw new Error(`DynamoDB 명령 주입이 없다: ${name}`);
  }
  if (typeof tableName !== "string" || tableName === "") throw new Error("테이블 이름 주입이 없다");

  return function adapterFor(model) {
    return new DynamoAdapter({ model, client, commands, tableName, now, clockSkewSeconds, retry: retryOptions, grantBacklink, grantSeal, issueGuard });
  };
}

const grantPk = (grantId) => pkFor("Grant", grantId);

// 연결 해제 폐기 범위(O472-02). 직접 폐기와 RevokeRetry 재시도가 같은 조건으로 폐기한다: 같은 계정·클라이언트이고 consentedAt <= disconnectedAt.
// 범위가 없으면(범위 없는 폐기) grant 존재만 본다. 범위가 불완전하면 던진다(fail-closed).
export function revokeScopeOf(scope) {
  if (scope === undefined || scope === null) return null;
  if (typeof scope.accountId !== "string" || scope.accountId === "" || typeof scope.clientId !== "string" || scope.clientId === ""
    || typeof scope.disconnectedAt !== "number" || !Number.isFinite(scope.disconnectedAt)) {
    throw new Error("폐기 범위가 불완전하다");
  }
  // 해제 식별자(disconnectId·disconnectKey)는 재시도 표식에 기록할 때 쓴다(O472-02). 있으면 그대로 담는다.
  const out = { accountId: scope.accountId, clientId: scope.clientId, disconnectedAt: scope.disconnectedAt };
  if (scope.disconnectId !== undefined) out.disconnectId = scope.disconnectId;
  if (scope.disconnectKey !== undefined) out.disconnectKey = scope.disconnectKey;
  // 동의 시각이 없는 옛 Grant를 폐기할 때만 켠다(RPL-619, 계약 §17.2.c). 재시도 표식에도 남아 예약 재시도가 같은 조건으로 폐기한다. 없으면 기존 조건 그대로다.
  if (scope.includeUndated === true) out.includeUndated = true;
  return out;
}

const nonEmptyString = (v) => typeof v === "string" && v !== "";

// 재시도 표식의 폐기 요청이 같은 요청인지 본다. 범위·해제 식별자·재시도 이유가 모두 같아야 같다.
// 같은 요청이면 기존 표식을 덮지 않고 TTL만 맞춘다. 다른 요청이면 범위를 넓히지 않도록 덮지 않는다.
const reasonOf = (m) => m.retryReason ?? (m.scope === undefined ? "revoke" : undefined); // 이유 없는 범위 없는 표식은 revoke(O472-02 이전)
const sameRetryRequest = (existing, item) => {
  if (!existing || reasonOf(existing) !== item.retryReason) return false;
  if (item.scope === undefined) return existing.scope === undefined;
  const a = existing.scope;
  const b = item.scope;
  return !!a && a.accountId === b.accountId && a.clientId === b.clientId && a.disconnectedAt === b.disconnectedAt
    && existing.disconnectId === item.disconnectId && existing.disconnectKey === item.disconnectKey;
};

// 표식 조건 충돌이 다른 요청 때문일 때 던진다. 호출자는 이를 삼키지 않는다(새 폐기 요청을 조용히 버리지 않는다, O472-02 (c)).
export class RevokeRetryConflictError extends Error {
  constructor() {
    super("RevokeRetry 표식이 다른 폐기 요청과 충돌한다");
    this.name = "RevokeRetryConflictError";
  }
}

// 재시도 표식 → 폐기 범위 판정. retryReason을 먼저 본다(O472-02, 계약 #100).
//   - "revoke": 범위 없는 폐기. 범위가 붙어 있으면 잘못된 표식이다.
//   - "disconnect": 해제 식별자와 완전한 범위가 있어야 한다. 하나라도 없으면 ok:false다(폐기하지 않는다).
//   - 그 밖의 값: ok:false다.
// 해제 요청 키(disconnectKey)의 접두사. disconnect.mjs의 해제 매핑 키(DisconnectOp#<해시>)와 같다. 순환 import를 피해 여기 둔다.
export const DISCONNECT_OP_KEY_PREFIX = "DisconnectOp#";
// 이유가 없고 범위도 없는 표식은 O472-02 이전의 범위 없는 폐기 표식이다(범위 필드가 도입되기 전에 쓰였다). 그 경우만 revoke로 본다.
// 범위가 붙어 있는데 이유가 없으면 판별할 수 없으므로 거부한다.
export function retryScopeOf(marker) {
  const reason = marker?.retryReason ?? (marker?.scope === undefined ? "revoke" : undefined);
  if (reason === "revoke") return marker.scope === undefined ? { ok: true, range: null } : { ok: false };
  if (reason !== "disconnect") return { ok: false };
  const s = marker.scope;
  if (!s || typeof s !== "object") return { ok: false };
  if (!nonEmptyString(marker.disconnectId) || marker.disconnectId !== s.disconnectId) return { ok: false };
  if (!nonEmptyString(marker.disconnectKey) || marker.disconnectKey !== s.disconnectKey) return { ok: false };
  if (!marker.disconnectKey.startsWith(DISCONNECT_OP_KEY_PREFIX)) return { ok: false };
  try {
    return { ok: true, range: revokeScopeOf(s) };
  } catch {
    return { ok: false };
  }
}

// grant revoked 확정 UpdateItem 입력. 범위가 있으면 조건에 계정·클라이언트·근거 동의 시각(<= :d)을 더한다.
export function revokeUpdateInput(tableName, grantId, scope) {
  const names = { "#rv": "revoked", "#pk": "pk" };
  const values = { ":t": true };
  let condition = "attribute_exists(#pk)";
  if (scope) {
    names["#aid"] = "accountId"; names["#cid"] = "clientId"; names["#ca"] = "consentedAt";
    values[":acc"] = scope.accountId; values[":cli"] = scope.clientId; values[":d"] = scope.disconnectedAt;
    // includeUndated: 동의 시각이 없는 옛 Grant도 해제 대상으로 본다(계약 §17.2.c).
    condition += ` AND #aid = :acc AND #cid = :cli AND ${scope.includeUndated === true ? "(attribute_not_exists(#ca) OR #ca <= :d)" : "#ca <= :d"}`;
  }
  return { TableName: tableName, Key: { pk: grantPk(grantId) }, UpdateExpression: "SET #rv = :t", ConditionExpression: condition, ExpressionAttributeNames: names, ExpressionAttributeValues: values };
}

// RT 재사용 확인 시 grant 폐기에 필요한 grantId 힌트. find()가 읽은 값을 기억해 두고, 재사용 확인 조회가
// 스로틀로 끝내 실패해도 폐기를 시도할 수 있게 한다. 크기 상한을 두어 메모리가 늘지 않게 한다.
const GRANT_HINT_CAP = 10000;
const reuseGrantHints = new Map();
// 테스트 전용: 모듈 전역 힌트 맵을 비운다. 운영 코드 경로에서는 호출하지 않는다(N2).
export function resetReuseGrantHintsForTest() {
  reuseGrantHints.clear();
}
function rememberGrantHint(pk, grantId) {
  reuseGrantHints.delete(pk);
  reuseGrantHints.set(pk, grantId);
  if (reuseGrantHints.size > GRANT_HINT_CAP) reuseGrantHints.delete(reuseGrantHints.keys().next().value);
}

// 스로틀(처리량 초과) 계열 오류 이름. 전체 요청 오류와 트랜잭션 사유 코드 둘 다 이 집합으로 본다.
export const THROTTLE_NAMES = new Set([
  "ThrottlingError", "ThrottlingException", "Throttling",
  "ProvisionedThroughputExceeded", "ProvisionedThroughputExceededException",
  "RequestLimitExceeded", "RequestThrottled",
]);
const isThrottle = (name) => THROTTLE_NAMES.has(name);

// 저장소 일시 오류. oidc-provider는 이 오류를 503 temporarily_unavailable로 응답한다(fail-closed, 500·인증 통과 아님).
export class StorageUnavailableError extends errors.OIDCProviderError {
  constructor(cause) {
    super(503, "temporarily_unavailable", { detail: "저장소 일시 오류" });
    this.cause = cause;
  }
}

export const REVOKE_MAX_ATTEMPTS = 3;
export const DEFAULT_RETRY = Object.freeze({
  attempts: REVOKE_MAX_ATTEMPTS,
  baseMs: 50,
  capMs: 800,
  maxTotalMs: 1500,
});
const realSleep = (ms) => new Promise((r) => setTimeout(r, ms));
// O472-M01: TransactionConflict는 상대 확정 트랜잭션이 아직 진행 중일 수 있어 판별을 짧게 재조회한다(총 약 80ms).
const AMBIGUOUS_CONSUME_READS = 3;
const AMBIGUOUS_CONSUME_RECHECK_MS = 40;

// 폐기 확정 쓰기만 상한이 있는 재시도를 한다. 지수 backoff + full jitter, 총 대기 상한을 둔다.
// 끝내 실패하면 마지막 오류를 던진다(fail-closed). 재시도 대상은 스로틀과 트랜잭션 충돌뿐이다.
async function withBoundedRetry(fn, retry) {
  const { attempts, baseMs, capMs, maxTotalMs, sleep, random } = retry;
  let total = 0;
  let last;
  for (let i = 0; i < attempts; i += 1) {
    try {
      return await fn();
    } catch (err) {
      last = err;
      const name = err?.cause?.name ?? err?.name;
      if (!(isThrottle(name) || name === "TransactionConflictException")) throw err;
      if (i === attempts - 1) break;
      const ceiling = Math.min(capMs, baseMs * 2 ** i);
      const delay = Math.min(Math.floor(random() * ceiling), Math.max(maxTotalMs - total, 0));
      total += delay;
      await sleep(delay);
    }
  }
  throw last;
}

class DynamoAdapter {
  constructor({ model, client, commands, tableName, now, clockSkewSeconds = DEFAULT_CLOCK_SKEW_SECONDS, retry = DEFAULT_RETRY, writeGate = null, grantBacklink = null, grantSeal = null, issueGuard = null }) {
    this.grantSeal = grantSeal; // Grant 쓰기 뒤 해제 마커 봉인 확인(createGrantSeal). 없으면 확인하지 않는다.
    this.model = model;
    this.issueGuard = issueGuard; // O472-R13-M01: 인가 코드 발급 조건 함수(ConditionCheck 항목 배열을 돌려준다).
    this.grantBacklink = grantBacklink; // 발급 전 동의 기록 백링크(Grant 쓰기 전에만 호출). 없으면 연결 해제 대상 grantId를 남기지 못한다.
    this.writeGate = writeGate; // 예약 실행의 쓰기 속도 게이트. 일반 요청 경로에서는 null이다.
    this.retry = { sleep: realSleep, random: Math.random, ...DEFAULT_RETRY, ...retry };
    this.clockSkewSeconds = clockSkewSeconds;
    this.client = client;
    this.c = commands;
    this.tableName = tableName;
    this.now = now;
    this.hashed = HASHED_MODELS.has(model);
  }

  // 모든 저장소 명령은 여기를 지난다. 스로틀은 503용 오류로 바꾼다. 다른 오류는 그대로 던진다.
  async send(command, { final = false } = {}) {
    if (this.writeGate && isWriteCommand(this.c, command)) await this.writeGate({ final });
    try {
      return await this.client.send(command);
    } catch (err) {
      if (isThrottle(err?.name)) throw new StorageUnavailableError(err);
      // 읽기(Get·Query) 실패는 모두 503으로 닫는다. 쓰기 조건 실패 등은 호출자가 그대로 판단한다.
      if (isReadCommand(this.c, command)) throw new StorageUnavailableError(err);
      throw err;
    }
  }

  buildItem(id, payload, expiresIn, issuedAt) {
    // oidc-provider는 payload에 값이 undefined인 속성(예: AccessToken의 extra)을 둘 수 있다. 실제 DynamoDB 문서 클라이언트는
    // removeUndefinedValues가 없으면 marshall에서 던진다(로컬 E2E에서 /token 500으로 재현). 저장 전에 undefined 속성을 깊이 제거한다.
    const stored = dropUndefined({ ...payload });
    if (this.hashed && stored.jti === id) stored.jti = sha256Hex(id);
    const item = { pk: pkFor(this.model, id), model: this.model, payload: stored, issuedAt };
    if (KIND_BY_MODEL[this.model]) item.kind = KIND_BY_MODEL[this.model];
    for (const field of TOP_LEVEL_FIELDS) {
      if (payload[field] !== undefined && (field !== "grantId" || this.model !== "Grant")) item[field] = payload[field];
    }
    if (this.model === "AccessToken" && payload.aud !== undefined) {
      item.resource = Array.isArray(payload.aud) ? payload.aud[0] : payload.aud;
    }
    if (payload.uid !== undefined) item.uid = payload.uid;
    if (payload.userCode !== undefined) item.userCode = payload.userCode;
    let ttl = typeof expiresIn === "number" ? expiresIn : undefined;
    if (this.model === "RefreshToken" && typeof payload.iiat === "number") {
      // 절대 수명: 최초 family 생성 시각 기준. 회전해도 90일을 다시 늘리지 않는다(a).
      const remaining = Math.max(payload.iiat + REFRESH_ABSOLUTE_SECONDS - issuedAt, 0);
      ttl = ttl === undefined ? remaining : Math.min(ttl, remaining);
    }
    if (ttl !== undefined) item.expiresAt = issuedAt + ttl; // 판정용(서버 시계). 검사는 이 값과 iat/iiat로 한다.
    // DynamoDB TTL은 정리용이다. 판정에 쓰지 않는다(§4.7). 판정 만료보다 늦게만 지워지도록 시계 오차 여유를 더한다.
    if (this.model === "RefreshToken" && typeof payload.iiat === "number") {
      item.ttl = payload.iiat + REFRESH_ABSOLUTE_SECONDS + this.clockSkewSeconds;
    } else if (item.expiresAt !== undefined) {
      item.ttl = item.expiresAt + this.clockSkewSeconds;
    }
    return item;
  }

  async upsert(id, payload, expiresIn) {
    // Grant 발급: 백링크(동의 기록에 grantId 조건부 ADD)와 Grant 쓰기는 같은 TransactWrite에서 쓴다(아래 Grant 분기, R8 MAJOR).
    let priorCa; // 이미 저장된 같은 grantId의 근거 동의 시각. 재저장은 이 값을 보존해야 한다(MAJOR-2).
    if (this.model === "Grant" && this.grantBacklink) {
      const prior = (await this.send(new this.c.GetCommand({ TableName: this.tableName, Key: { pk: grantPk(id) }, ConsistentRead: true })))?.Item;
      if (prior !== undefined) {
        // 기존 항목이 있으면 같은 동의로 쓸 때만 허용한다. 다른 동의(재동의)로 옛 grant를 되살리면 거부한다.
        const expected = grantConsentScope.getStore();
        if (typeof prior.consentedAt !== "number" || typeof expected?.consentedAt !== "number" || prior.consentedAt !== expected.consentedAt) {
          throw new errors.InvalidGrant({ detail: "다른 동의로 기존 grant를 다시 쓸 수 없다" });
        }
        priorCa = prior.consentedAt;
      }
    }
    const issuedAt = this.now();
    const item = this.buildItem(id, payload, expiresIn, issuedAt);
    // O472-R16-G01: 새 사슬의 뿌리. 회전은 이 값을 이어받는다(아래 회전 분기).
    if (this.model === "RefreshToken") item.chain = item.pk;
    // 연결 해제 판정용: 이 grant가 근거로 삼은 동의 시각(백링크 원자 조건에서 읽음). 발급 시각과 다르다.
    if (this.model === "Grant" && this.grantBacklink && typeof grantConsentScope.getStore()?.consentedAt === "number") item.consentedAt = grantConsentScope.getStore().consentedAt;
    // 동의 세대 증명(M-01): consentedAt은 같은 초에 세대가 바뀌면 같을 수 있다. 그래서 세대 식별자(consentVersion)도 함께 남긴다.
    if (this.model === "Grant" && this.grantBacklink && typeof grantConsentScope.getStore()?.version === "string") item.consentVersion = grantConsentScope.getStore().version;
    const scope = rotationScope.getStore();
    const grantId = payload.grantId;

    // 회전: 보류된 이전 RT 소비와 새 RT 쓰기를 한 트랜잭션으로 수행한다(b).
    if (this.model === "RefreshToken" && scope?.pendingConsume && grantId !== undefined) {
      const old = scope.pendingConsume;
      scope.pendingConsume = null;
      const oldRow = await this.rawGet(old.pk);
      const chain = typeof oldRow?.chain === "string" ? oldRow.chain : undefined;
      // O472-R18: chain 표식이 없는 legacy 행은 폐기 사슬을 보장할 수 없으므로 회전을 거부한다(fail-closed).
      // 재사용 탐지가 아니므로 grant는 폐기하지 않는다. 아무것도 쓰지 않고 닫는다.
      if (oldRow !== undefined && chain === undefined) {
        logRefusal(OAUTH_TOKEN_EVENT, "refresh_unchained_legacy");
        throw new errors.InvalidGrant({ detail: "사슬 표식이 없는 legacy refresh token은 회전할 수 없다" });
      }
      if (chain !== undefined) item.chain = chain;
      // O472-R16-G01: 사슬 폐기 표식이 있으면 이 회전은 쓰지 않는다(끝 RT 갱신 차단).
      const chainItems = chain === undefined ? [] : [{ ConditionCheck: { TableName: this.tableName, Key: { pk: pkFor("RevokedChain", chain) }, ConditionExpression: "attribute_not_exists(#pk)", ExpressionAttributeNames: { "#pk": "pk" } } }];
      await this.transact([
        // D472-R10-m01 후속: 소비 기록에 후속 RT의 pk를 같은 트랜잭션으로 남긴다.
        // /revoke 정리가 GSI 질의 없이 강한 일관성 읽기로 후속 RT를 따라갈 수 있게 한다.
        { Update: { TableName: this.tableName, Key: { pk: old.pk }, UpdateExpression: "SET #consumed = :now, #succ = :succ",
          ConditionExpression: "attribute_exists(#pk) AND attribute_not_exists(#consumed)",
          ExpressionAttributeNames: { "#pk": "pk", "#consumed": "consumed", "#succ": "successor" },
          ExpressionAttributeValues: { ":now": issuedAt, ":succ": item.pk } } },
        { Put: { TableName: this.tableName, Item: item } },
        { ConditionCheck: { TableName: this.tableName, Key: { pk: grantPk(grantId) },
          ConditionExpression: "attribute_exists(#pk) AND attribute_not_exists(#rv)",
          ExpressionAttributeNames: { "#pk": "pk", "#rv": "revoked" } } },
        ...chainItems,
      ], { consumeIndex: 0, grantCheckIndex: 2, grantId, consumePk: old.pk, chainCheckIndex: chain === undefined ? -1 : 3 });
      return;
    }

    // O472-R13-M01: 인가 코드 발급은 grant의 근거 동의 세대가 지금도 같을 때만 쓴다.
    // 재사용 판정(hasReusableConsent)과 코드 쓰기 사이에 동의가 바뀌거나 해제되면 쓰기 조건이 실패해 코드를 내지 않는다(계약 §10.2 G1).
    // 판정 시점과 쓰기 시점이 다르므로 쓰기 자체에 조건을 건다(같은 TransactWrite).
    if (this.model === "AuthorizationCode" && this.issueGuard) {
      await this.issueCodeGuarded(item, payload);
      return;
    }

    // 토큰 저장: grant가 폐기되었으면 쓰지 않는다(폐기와 신규 발급 겹침, e).
    if (grantId !== undefined && this.model !== "Grant") {
      await this.transact([
        { ConditionCheck: { TableName: this.tableName, Key: { pk: grantPk(grantId) },
          ConditionExpression: "attribute_exists(#pk) AND attribute_not_exists(#rv)",
          ExpressionAttributeNames: { "#pk": "pk", "#rv": "revoked" } } },
        { Put: { TableName: this.tableName, Item: item } },
      ], { consumeIndex: -1, grantCheckIndex: 0, grantId });
      return;
    }

    if (this.model === "Grant") {
      // 폐기된 grant를 같은 id로 다시 쓰면 revoked 표시가 사라져 되살아난다. 조건부로 막는다(MINOR-3).
      // 조건: 폐기 표식이 없고, 근거 동의 시각이 처음 쓰는 것이거나 기존 값과 같다(재저장이 동의 시각을 바꾸지 못한다).
      const caCond = priorCa === undefined ? "attribute_not_exists(#ca)" : "(attribute_not_exists(#ca) OR #ca = :ca)";
      const putSpec = {
        TableName: this.tableName,
        Item: item,
        ConditionExpression: `attribute_not_exists(#rv) AND ${caCond}`,
        ExpressionAttributeNames: { "#rv": "revoked", "#ca": "consentedAt" },
        ...(priorCa === undefined ? {} : { ExpressionAttributeValues: { ":ca": priorCa } }),
      };
      const rejected = () => new errors.InvalidGrant({ detail: "폐기되었거나 다른 동의로 기록된 grant다" });
      if (this.grantBacklink) {
        // 백링크(AuthTx 예약·동의 버전 확인)와 Grant 쓰기를 한 트랜잭션으로 묶는다(R8 MAJOR).
        // 쓰기 직전에 예약이 만료되거나 해제되면 백링크와 Grant 쓰기가 함께 취소된다. Grant만 남는 중간 상태가 없다.
        // 발급 이력도 같은 트랜잭션에 넣는다(RPL-619). 이력을 읽지 못하거나 Grant의 ttl을 정할 수 없으면 Grant도 쓰지 않는다.
        if (!Number.isFinite(item.ttl)) throw new errors.InvalidGrant({ detail: "만료를 정할 수 없는 grant는 발급하지 않는다" });
        const { accountId, clientId } = payload;
        for (let attempt = 1; ; attempt += 1) {
          const seen = await readGrantHistory({ client: this.client, commands: this.c, tableName: this.tableName, accountId, clientId });
          try {
            await this.grantBacklink({ accountId, clientId, grantId: id, expected: grantConsentScope.getStore(),
              extraItems: [{ Put: putSpec }], historyItem: grantHistoryUpdate(seen, { accountId, clientId, grantId: id, ttl: item.ttl, now: this.now() }) });
            break;
          } catch (err) {
            if (err?.code === "GRANT_PUT_REJECTED") throw rejected();
            if (err?.retryGrantWrite !== true || attempt >= GRANT_ISSUE_ATTEMPTS) throw err;
            await this.retry.sleep(conflictDelay(attempt, this.retry.random));
          }
        }
      } else {
        try {
          await this.send(new this.c.PutCommand(putSpec));
        } catch (err) {
          if (err?.name === "ConditionalCheckFailedException") throw rejected();
          throw err;
        }
      }
      // 쓰기 뒤 봉인 확인: 해제 마커가 이 grant보다 뒤면 폐기하고 발급을 막는다. 확인 실패도 발급을 막는다(fail-closed).
      // 토큰은 이 함수가 성공해야만 만들어지므로 토큰이 나가기 전에 막힌다.
      if (this.grantSeal) {
        let verdict;
        try {
          verdict = await this.grantSeal({ accountId: payload?.accountId, clientId: payload?.clientId, consentedAt: item.consentedAt });
        } catch {
          // 봉인을 읽지 못했다: 발급만 거부한다. 폐기는 하지 않는다(마커 >= 동의 시각을 확인한 경우에만 폐기).
          throw new errors.InvalidGrant({ detail: "발급 봉인을 확인할 수 없다" });
        }
        if (verdict !== true) {
          try { await this.revokeGrantRecord(id); } catch { /* 토큰은 나가지 않았다. 폐기 실패는 다음 해제 열거가 처리한다 */ }
          throw new errors.InvalidGrant({ detail: "연결 해제로 폐기된 grant다" });
        }
      }
      return;
    }

    await this.send(new this.c.PutCommand({ TableName: this.tableName, Item: item }));
  }

  async issueCodeGuarded(item, payload) {
    const grantId = payload?.grantId;
    if (typeof grantId !== "string") throw new errors.InvalidGrant({ detail: "grant 없이 코드를 발급할 수 없다" });
    const gc = (await this.send(new this.c.GetCommand({ TableName: this.tableName, Key: { pk: grantPk(grantId) }, ConsistentRead: true })))?.Item;
    if (!gc || gc.revoked !== undefined || typeof gc.consentedAt !== "number") throw new errors.InvalidGrant({ detail: "발급할 grant가 없거나 폐기됐다" });
    // O472-R15-M01: 같은 요청에서 고정한 버전·에폭이 없으면 발급하지 않는다(fail-closed). 호출자 검사에 기대지 않고 쓰기 조건으로 본다.
    const snap = issuanceSnapshotScope.getStore()?.get(issuanceKey(payload.accountId, payload.clientId));
    if (!snap || typeof snap.version !== "string" || snap.version === "" || !Number.isInteger(snap.epoch)) {
      throw new errors.InvalidGrant({ detail: "동의 버전·에폭이 고정되지 않아 코드를 발급할 수 없다" });
    }
    const guards = this.issueGuard({
      accountId: payload.accountId, clientId: payload.clientId, grantConsentedAt: gc.consentedAt, now: this.now(),
      pinnedVersion: snap.version, pinnedEpoch: snap.epoch,
    });
    try {
      await this.send(new this.c.TransactWriteCommand({ TransactItems: [
        { ConditionCheck: { TableName: this.tableName, Key: { pk: grantPk(grantId) },
          ConditionExpression: "attribute_exists(#pk) AND attribute_not_exists(#rv)",
          ExpressionAttributeNames: { "#pk": "pk", "#rv": "revoked" } } },
        ...guards,
        { Put: { TableName: this.tableName, Item: item } },
      ] }));
    } catch (err) {
      if (err?.name !== "TransactionCanceledException") throw err;
      const reasons = err.CancellationReasons ?? [];
      if (reasons.some((r) => isThrottle(r?.Code))) throw new StorageUnavailableError(err);
      throw new errors.InvalidGrant({ detail: "동의 세대가 바뀌었거나 해제되어 코드를 발급하지 않는다" });
    }
  }

  /**
   * O472-M01: 소비 충돌의 상대(회전·/revoke 확정)를 강한 일관성으로 판별한다.
   * 반환: "absent"(RT 없음) · "consumed"(재사용 증거) · "intent"(폐기 의도·사슬 표식, 미소비) · "undecided"(판별 불가).
   * TransactionConflict는 상대 확정이 아직 진행 중일 수 있어 짧게 재조회한다. 그 밖의 사유는 1회만 본다(기존 동작).
   */
  async judgeConsumeConflict(consumePk, consumeCode) {
    const reads = consumeCode === "TransactionConflict" ? AMBIGUOUS_CONSUME_READS : 1;
    for (let i = 0; i < reads; i += 1) {
      if (i > 0) await realSleep(AMBIGUOUS_CONSUME_RECHECK_MS);
      const row = await this.rawGet(consumePk);
      if (row === undefined) return "absent";
      if (row.consumed !== undefined) return "consumed";
      const chain = typeof row.chain === "string" ? row.chain : undefined;
      const chainMarked = chain !== undefined && (await this.rawGet(pkFor("RevokedChain", chain))) !== undefined;
      if (row.revokeRequested !== undefined || chainMarked) return "intent";
    }
    return "undecided";
  }

  async transact(items, { consumeIndex, grantCheckIndex, grantId, consumePk, chainCheckIndex = -1 }) {
    try {
      await this.send(new this.c.TransactWriteCommand({ TransactItems: items }));
    } catch (err) {
      if (err?.name !== "TransactionCanceledException") throw err;
      const reasons = err.CancellationReasons ?? [];
      const code = (i) => (i >= 0 ? reasons[i]?.Code : undefined);
      const consumeCode = code(consumeIndex);
      // 1) 소비 항목이 경쟁 사유(ConditionalCheckFailed, TransactionConflict 등)면 다른 항목과 무관하게 경쟁 패배다.
      //    grant를 폐기하고 invalid_grant로 닫는다(§4.3 6단계). 폐기가 확정되지 않으면 throw(fail-closed).
      //    스로틀 혼합 여부와 무관하게 먼저 본다. 그래야 재사용 탐지가 스로틀에 가려지지 않는다(RPL-448 R1 F1).
      if (consumeCode && consumeCode !== "None" && !isThrottle(consumeCode)) {
        // O472-R11-M01: 소비할 RT가 없어졌다면(/revoke로 삭제된 RT의 회전 요청) 재사용 증거가 아니다.
        // 이 경우 추가 발급만 거부하고 Grant·AT는 건드리지 않는다(계약 맞춤). 소비 기록이 있거나 미소비 경합이면 기존대로 폐기한다.
        let reuseConfirmed = false; // 로그 사유에만 쓴다. 아래 폐기·거부 동작은 이 값과 무관하다.
        if (consumePk !== undefined) {
          // O472-R20-M01: 폐기 진행 중인(의도 또는 사슬 표식이 있는) 미소비 RT의 회전 경합은 재사용 탐지가 아니다.
          // grant를 폐기하지 않고 회전만 거부한다. 소비된 RT의 재사용은 아래 기존 경로(grant 폐기)를 그대로 탄다.
          const verdict = await this.judgeConsumeConflict(consumePk, consumeCode);
          if (verdict === "absent") {
            logRefusal(OAUTH_TOKEN_EVENT, "refresh_absent");
            throw new errors.InvalidGrant({ detail: "폐기된 refresh token으로 회전할 수 없다" });
          }
          if (verdict === "intent") {
            logRefusal(OAUTH_TOKEN_EVENT, "refresh_revoke_pending");
            throw new errors.InvalidGrant({ detail: "폐기 진행 중인 refresh token의 회전을 거부한다(grant 유지)" });
          }
          // O472-M01: TransactionConflict인데 재조회 뒤에도 소비·의도 중 어느 쪽인지 판별되지 않으면 grant를 폐기하지 않는다.
          // 재사용인지 확정할 수 없으므로 재시도 가능한 503으로 닫는다(계약 §4.3 6단계: 판별 전 폐기 금지).
          if (verdict === "undecided" && consumeCode === "TransactionConflict") throw new StorageUnavailableError(err);
          reuseConfirmed = verdict === "consumed";
        }
        await this.revokeGrantRecord(grantId);
        logRefusal(OAUTH_TOKEN_EVENT, reuseConfirmed ? "refresh_already_used" : "refresh_not_usable");
        throw new ConsumeConflictError();
      }
      // 2) 소비 사유가 None이거나 스로틀이고, 트랜잭션의 어느 항목이든 스로틀이면 503. grant는 폐기하지 않는다(NOTE-1).
      //    모든 항목을 본다(G1). 새 RT·토큰 Put만 스로틀이어도 일시 오류로 닫는다.
      if (reasons.some((r) => isThrottle(r?.Code))) throw new StorageUnavailableError(err);
      // O472-R16-G01: 사슬 폐기 표식이 있으면 이 RT 사슬의 회전은 거부한다(폐기 진행 중인 사슬).
      if (chainCheckIndex >= 0 && reasons[chainCheckIndex] && reasons[chainCheckIndex].Code !== "None") {
        logRefusal(OAUTH_TOKEN_EVENT, "refresh_chain_revoked");
        throw new errors.InvalidGrant({ detail: "폐기 중인 refresh token 사슬로 회전할 수 없다" });
      }
      // 3) grant 확인 사유가 경쟁 사유(ConditionalCheckFailed 등)면 폐기된 grant다.
      if (grantCheckIndex >= 0 && reasons[grantCheckIndex] && reasons[grantCheckIndex].Code !== "None") {
        logRefusal(OAUTH_TOKEN_EVENT, "grant_revoked");
        throw new errors.InvalidGrant({ detail: "폐기된 grant다" });
      }
      throw err;
    }
  }

  /** 강한 일관성으로 RT 항목이 없는지 본다(삭제된 RT 판별, O472-R11-M01). */
  async rtAbsent(pk) {
    const item = (await this.send(new this.c.GetCommand({ TableName: this.tableName, Key: { pk }, ConsistentRead: true })))?.Item;
    return item === undefined;
  }

  /**
   * Grant의 저장된 동의 세대를 ConsistentRead로 읽는다. oidc 모델 payload에는 이 값이 없어서 따로 둔다.
   * 반환: null = Grant가 없거나 폐기됐다. 객체 = Grant가 있다. consentedAt·consentVersion은 없을 수 있다(세대 증명 부재).
   * 호출자는 세대가 증명되지 않으면 재사용하지 않는다(M-01·m-01). 발급 가드(issueCodeGuarded)는 바꾸지 않는다.
   */
  async grantGeneration(id) {
    if (this.model !== "Grant" || typeof id !== "string") return null;
    const item = (await this.send(new this.c.GetCommand({ TableName: this.tableName, Key: { pk: pkFor("Grant", id) }, ConsistentRead: true })))?.Item;
    if (!item || item.revoked !== undefined) return null;
    return {
      consentedAt: typeof item.consentedAt === "number" ? item.consentedAt : undefined,
      consentVersion: typeof item.consentVersion === "string" && item.consentVersion !== "" ? item.consentVersion : undefined,
    };
  }

  async find(id) {
    const pk = pkFor(this.model, id);
    const res = await this.send(new this.c.GetCommand({
      TableName: this.tableName,
      Key: { pk },
      ConsistentRead: true,
    }));
    const item = res?.Item;
    if (!item) return undefined;
    // 폐기된 grant는 provider에 보이지 않는다(재발급·재사용 경로가 grant를 찾지 못하게 한다).
    if (this.model === "Grant" && item.revoked !== undefined) return undefined;
    const payload = { ...item.payload };
    if (this.hashed && "jti" in payload) payload.jti = id;
    if (item.consumed !== undefined) payload.consumed = item.consumed;
    if (item.revokeRequested !== undefined) payload.revokeRequested = true;
    if (this.model === "RefreshToken" && payload.grantId) rememberGrantHint(pk, payload.grantId);
    return payload;
  }

  async consume(id) {
    const scope = rotationScope.getStore();
    if (this.model === "RefreshToken" && scope) {
      // 보류: 같은 요청의 새 RT 저장 때 원자적으로 수행한다.
      scope.pendingConsume = { pk: pkFor(this.model, id) };
      return;
    }
    const pk = pkFor(this.model, id);
    try {
      await this.send(new this.c.UpdateCommand({
        TableName: this.tableName,
        Key: { pk },
        UpdateExpression: "SET #consumed = :now",
        ConditionExpression: "attribute_exists(#pk) AND attribute_not_exists(#consumed)",
        ExpressionAttributeNames: { "#pk": "pk", "#consumed": "consumed" },
        ExpressionAttributeValues: { ":now": this.now() },
      }));
    } catch (err) {
      if (err?.name !== "ConditionalCheckFailedException") throw err;
      // 이미 소비된 RT의 재사용이 확정됐다. RT면 grant를 폐기해야 하므로 grantId를 얻는다(R1 권고).
      if (this.model === "RefreshToken") {
        const grantId = await this.reuseGrantId(pk);
        if (grantId) await this.revokeGrantRecord(grantId);
      }
      logRefusal(OAUTH_TOKEN_EVENT, this.model === "RefreshToken" ? "refresh_not_usable" : "authorization_code_not_usable");
      throw new ConsumeConflictError();
    }
  }

  async destroy(id) {
    // oidc-provider는 재사용 탐지·폐기 때 Grant.destroy를 부른다. 삭제하지 않고 폐기 표시로 바꾼다(d).
    if (this.model === "Grant") {
      await this.revokeGrantRecord(id);
      return;
    }
    const pk = pkFor(this.model, id);
    if (this.model === "RefreshToken") {
      // R9-M01: 폐기 정책의 미소비 확인과 삭제 사이에 회전이 RT를 소비할 수 있다. 삭제는 "미소비일 때만" 조건부다.
      // /revoke 범위의 처리는 revokeRefreshTokenRequest가 맡는다(O472-R13-M02).
      if (revocationScope.getStore() === true) {
        await this.revokeRefreshTokenRequest(pk);
        return;
      }
      try {
        await this.send(new this.c.DeleteCommand({
          TableName: this.tableName,
          Key: { pk },
          ConditionExpression: "attribute_not_exists(#consumed)",
          ExpressionAttributeNames: { "#consumed": "consumed" },
        }));
      } catch (err) {
        if (err?.name !== "ConditionalCheckFailedException") throw err;
        // 재사용 탐지(/token 범위): 소비된 RT의 grant를 폐기한다.
        const grantId = await this.reuseGrantId(pk);
        if (grantId) await this.revokeGrantRecord(grantId);
      }
      return;
    }
    await this.send(new this.c.DeleteCommand({ TableName: this.tableName, Key: { pk } }));
  }

  /**
   * O472-R13-M02: /revoke 범위의 RT 폐기 상태 기계.
   * 불변조건
   *  I1. 폐기 의도(revokeRequested)는 어떤 삭제보다 먼저 쓴다. 의도 쓰기가 실패하면 아무 부작용도 없다(오류로 닫힌다).
   *  I2. 소비된 RT를 포함해 제시된 RT의 /revoke는 항상 폐기 의도를 쓰고 같은 회전 사슬의 후속 RT를 끝까지 지운다(Owner 결정 2026-12-17, 사슬 폐기 허용). 의도가 남아 있으면 같은 /revoke 재요청이 정리를 이어간다. Grant·AT·다른 Family·로그인 세션·동의는 폐기하지 않는다. 이미 없는 토큰은 RFC 7009에 따라 기존 응답을 유지한다.
   *  I3. 정리는 끝 RT를 확인하거나 지운 뒤에만 완료다. 완료되면 의도와 커서를 조건부로 지운다.
   *  I4. 커서(revokeCursor)는 홉마다 갱신한다. 64홉 상한에 걸리면 커서를 남기고 재시도 가능한 오류로 닫는다(진척 보장).
   * 실패 구간: 의도 전(부작용 없음, 재시도는 처음부터), 의도 뒤(의도·커서가 남아 재요청이 이어감), 완료 쓰기 실패(재요청이 끝 확인을 다시 한다).
   */
  async revokeRefreshTokenRequest(pk) {
    // O472-R19: 폐기 의도와 사슬 차단 표식은 한 트랜잭션으로 함께 확정한다(둘 다 쓰이거나 둘 다 쓰이지 않는다).
    // 표식을 따로 쓰면 의도만 남고 표식이 실패하는 구간에서 후속 RT가 회전될 수 있다(외부 검수 O472-R18-M01).
    const presented = await this.rawGet(pk);
    if (presented === undefined) return; // RT가 이미 없다
    const chain = typeof presented.chain === "string" ? presented.chain : undefined;
    const now = this.now();
    const items = [{ Update: {
      TableName: this.tableName, Key: { pk },
      UpdateExpression: "SET #rr = :t", ConditionExpression: "attribute_exists(#pk)",
      ExpressionAttributeNames: { "#pk": "pk", "#rr": "revokeRequested" }, ExpressionAttributeValues: { ":t": now },
    } }];
    if (chain !== undefined) {
      // 같은 사슬 표식이 이미 있으면 성공으로 본다(멱등). 다른 값이 있을 수 없으므로 chain 값으로 충분하다.
      items.push({ Put: {
        TableName: this.tableName,
        Item: { pk: pkFor("RevokedChain", chain), model: "RevokedChain", chain, ttl: now + REFRESH_ABSOLUTE_SECONDS + this.clockSkewSeconds },
        ConditionExpression: "attribute_not_exists(#pk) OR #ch = :c",
        ExpressionAttributeNames: { "#pk": "pk", "#ch": "chain" }, ExpressionAttributeValues: { ":c": chain },
      } });
    }
    try {
      await this.send(new this.c.TransactWriteCommand({ TransactItems: items }));
    } catch (err) {
      // 조건 실패(첫 항목)는 RT가 그 사이 사라졌다는 뜻이다. 아무것도 쓰이지 않았으므로 멱등 성공이다.
      if (err?.name === "TransactionCanceledException" && err.CancellationReasons?.[0]?.Code === "ConditionalCheckFailed") return;
      // 그 밖의 모든 실패(스로틀·충돌·표식 조건·주입된 장애)는 폐기 미접수다. 트랜잭션은 전부 아니면 전무이므로
      // 부분 상태가 없다. 재시도 가능한 오류로 닫고, 같은 요청 재시도는 멱등하다.
      throw new StorageUnavailableError(err);
    }
    try {
      await this.send(new this.c.DeleteCommand({
        TableName: this.tableName, Key: { pk },
        ConditionExpression: "attribute_not_exists(#consumed)",
        ExpressionAttributeNames: { "#consumed": "consumed" },
      }));
      return; // 미소비 RT를 지웠다. 의도 표식도 함께 사라진다.
    } catch (err) {
      if (err?.name !== "ConditionalCheckFailedException") throw new StorageUnavailableError(err); // O472-R20-N1: 재시도 가능 오류(503)
    }
    await this.discardRacingChain(pk);
  }

  /** I4: 커서를 전진시킨다. 의도가 이미 지워졌으면 false(다른 시도가 완료했다). */
  async setRevokeCursor(aPk, cursor) {
    try {
      await this.send(new this.c.UpdateCommand({
        TableName: this.tableName, Key: { pk: aPk },
        UpdateExpression: "SET #cur = :c", ConditionExpression: "attribute_exists(#rr)",
        ExpressionAttributeNames: { "#rr": "revokeRequested", "#cur": "revokeCursor" }, ExpressionAttributeValues: { ":c": cursor },
      }));
      return true;
    } catch (err) {
      if (err?.name === "ConditionalCheckFailedException") return false;
      throw err;
    }
  }

  /** I3: 완료 표시. 의도와 커서를 지운다. 이미 지워졌으면 멱등이다. */
  async completeRevokeRequest(aPk) {
    try {
      await this.send(new this.c.UpdateCommand({
        TableName: this.tableName, Key: { pk: aPk },
        UpdateExpression: "REMOVE #rr, #cur", ConditionExpression: "attribute_exists(#pk)",
        ExpressionAttributeNames: { "#pk": "pk", "#rr": "revokeRequested", "#cur": "revokeCursor" },
      }));
    } catch (err) {
      if (err?.name !== "ConditionalCheckFailedException") throw err;
    }
  }

  /**
   * 소비된 RT A에서 시작한 후속 사슬을 정리한다. 커서(없으면 A.successor)부터 강한 일관성으로 따라간다.
   * 끝(없음·미소비 삭제 성공·후속 없는 legacy)에 닿았을 때만 완료한다. 홉 상한이면 커서를 남기고 재시도 가능한 오류를 던진다.
   */
  async discardRacingChain(aPk) {
    const a = await this.rawGet(aPk);
    if (!a || a.revokeRequested === undefined) return; // 의도가 없다: 정리할 것이 없다
    let cursor = typeof a.revokeCursor === "string" ? a.revokeCursor : a.successor;
    if (typeof cursor !== "string" && a.consumed !== undefined) throw unverifiableChain();
    for (let hops = 0; hops < REVOKE_HOP_BUDGET; hops += 1) {
      if (typeof cursor !== "string") return this.completeRevokeRequest(aPk);
      const rec = await this.rawGet(cursor);
      if (!rec) return this.completeRevokeRequest(aPk);
      if (rec.consumed === undefined) {
        try {
          await this.send(new this.c.DeleteCommand({
            TableName: this.tableName, Key: { pk: cursor },
            ConditionExpression: "attribute_not_exists(#consumed)",
            ExpressionAttributeNames: { "#consumed": "consumed" },
          }));
          return this.completeRevokeRequest(aPk);
        } catch (err) {
          if (err?.name !== "ConditionalCheckFailedException") throw err;
          continue; // 방금 회전이 소비했다. 같은 커서를 다시 읽어 후속을 따라간다.
        }
      }
      if (!rec.successor) throw unverifiableChain();
      cursor = rec.successor;
      if (!(await this.setRevokeCursor(aPk, cursor))) return; // 의도가 사라졌다: 다른 시도가 끝냈다
    }
    throw new StorageUnavailableError(new Error("revocation chain budget exhausted; cursor persisted"));
  }

  /**
   * grant 폐기: (1) grant 레코드에 revoked를 조건부로 확정하고 (2) 같은 grantId의 토큰을 정리한다.
   * (1) 실패는 던진다(폐기가 확정되지 않았다). (2) 실패는 RevokeRetry 표식을 남기고 돌려준다.
   */
  async revokeGrantRecord(grantId, scope = null) {
    const range = revokeScopeOf(scope);
    const input = revokeUpdateInput(this.tableName, grantId, range);
    // 표식 TTL 판단용 확정 여부(계약 §17.2.c): revoked 확정 또는 grant 없음이면 확정이다.
    let revoked = false;
    try {
      await withBoundedRetry(() => this.send(new this.c.UpdateCommand(input)), this.retry);
      revoked = true;
    } catch (err) {
      if (err?.name !== "ConditionalCheckFailedException") {
        // 폐기 쓰기가 확정되지 않았다. 성공으로 보지 않고 재시도 표식을 남긴 뒤 던진다(fail-closed, RPL-448 Lane C).
        // 표식 TTL은 grant를 다시 읽어 확정 여부가 맞을 때만 붙인다. 읽지 못하면 확정이 아니다.
        const confirmed = await grantRevokedOrAbsent(this, this.tableName, grantId);
        await this.markRevokeRetryBestEffort(grantId, { revoked: confirmed, scope: range });
        throw err;
      }
      // 조건 실패: grant가 없으면 폐기할 대상이 없어 확정이다(계약 §17.2.c). 범위가 있는데 grant가 남아 있으면 범위 밖이다(폐기하지 않는다).
      if (range && await grantPresent(this, this.tableName, grantId)) {
        throw new Error("폐기 범위 밖의 grant다");
      }
      revoked = true;
    }
    let cleaned = true;
    try {
      await this.cleanupGrantTokens(grantId);
    } catch {
      cleaned = false;
      await this.markRevokeRetryBestEffort(grantId, { revoked, scope: range });
    }
    return { cleaned };
  }

  // 재시도 표식을 남긴다. grantId를 알 때만 호출한다. 이미 있으면 덮지 않는다(시도 횟수 보존).
  // revoked가 true(폐기 확정)일 때만 7일 TTL을 붙인다. 그 밖에는 TTL 없이 남겨 복구 전까지 지워지지 않게 한다.
  async markRevokeRetry(grantId, { revoked = false, scope = null } = {}) {
    const t = this.now();
    const item = {
      pk: revokeRetryPk(grantId), retryGrantId: grantId, createdAt: t, attempts: 0, nextAt: t, retryPending: REVOKE_RETRY_PENDING,
      ver: 1,
      // 재시도는 원래 폐기와 같은 범위로만 폐기한다(O472-02). 범위가 없으면 grant 존재만 본다.
      retryReason: scope ? "disconnect" : "revoke",
    };
    if (scope) {
      // 해제 재시도는 해제 식별자를 함께 기록한다. 식별자 없이는 어떤 해제의 표식인지 특정할 수 없어 쓰지 않는다(O472-02 (a)).
      if (!nonEmptyString(scope.disconnectId) || !nonEmptyString(scope.disconnectKey)) throw new Error("재시도 표식에는 해제 식별자가 필요하다");
      item.scope = revokeScopeOf(scope);
      item.disconnectId = scope.disconnectId;
      item.disconnectKey = scope.disconnectKey;
    }
    if (revoked) item.ttl = t + REVOKE_RETRY_TTL_SECONDS;
    try {
      await this.send(new this.c.PutCommand({
        TableName: this.tableName,
        Item: item,
        ConditionExpression: "attribute_not_exists(#pk)",
        ExpressionAttributeNames: { "#pk": "pk" },
      }));
    } catch (err) {
      if (err?.name !== "ConditionalCheckFailedException") throw err;
      // 표식이 이미 있다. 같은 요청이면 확정 여부에 맞춰 TTL만 갱신(확정)하거나 제거(미확정)한다.
      // 다른 요청이면 덮지 않는다. 범위를 넓히거나 기존 요청을 지우면 안 된다. 새 요청을 잃지 않도록 실패로 던진다(O472-02 (c)).
      const existing = (await this.send(new this.c.GetCommand({ TableName: this.tableName, Key: { pk: item.pk }, ConsistentRead: true })))?.Item;
      if (!sameRetryRequest(existing, item)) throw new RevokeRetryConflictError();
      // 같은 요청이라도 includeUndated가 새로 필요하면 표식에 더한다. 빠지면 예약 재시도가 시각 없는 Grant를 범위 밖으로 보고 표식을 지운다(RPL-619).
      // 이미 켜진 표식은 끄지 않는다.
      const addUndated = item.scope?.includeUndated === true && existing.scope.includeUndated !== true;
      await this.setMarkerTtl(grantId, revoked, addUndated ? item.scope : null);
    }
  }

  // 이미 있는 표식의 TTL을 확정 상태에 맞춘다. 확정이면 7일 갱신, 아니면 제거한다. 표식은 발견 상태(retryPending)를 유지한다.
  // 표식이 그 사이 사라졌다면 무시한다.
  // scope를 주면 같은 해제 요청의 표식일 때만 범위를 함께 바꾼다. 그 사이 사라졌거나 다른 요청의 표식이면 충돌로 던진다(재시도를 잃지 않는다).
  async setMarkerTtl(grantId, confirmed, scope = null) {
    const pk = revokeRetryPk(grantId);
    // 모든 표식 쓰기는 버전(ver)을 올린다. 예약 실행은 삭제 직전에 버전이 그대로인지 확인한다(M20-5).
    const bump = "#ver = if_not_exists(#ver, :z) + :one";
    const sc = scope ? "#sc = :sc, " : "";
    const expr = confirmed ? `SET ${sc}#ttl = :ttl, #rp = :p, ${bump}` : `SET ${sc}#rp = :p, ${bump} REMOVE #ttl`;
    const values = { ":p": REVOKE_RETRY_PENDING, ":z": 0, ":one": 1 };
    if (confirmed) values[":ttl"] = this.now() + REVOKE_RETRY_TTL_SECONDS;
    if (scope) Object.assign(values, { ":sc": scope, ":di": scope.disconnectId, ":dk": scope.disconnectKey });
    try {
      await this.send(new this.c.UpdateCommand({
        TableName: this.tableName,
        Key: { pk },
        UpdateExpression: expr,
        ConditionExpression: scope ? "attribute_exists(#pk) AND #di = :di AND #dk = :dk" : "attribute_exists(#pk)",
        ExpressionAttributeNames: { "#pk": "pk", "#ttl": "ttl", "#rp": "retryPending", "#ver": "ver", ...(scope ? { "#sc": "scope", "#di": "disconnectId", "#dk": "disconnectKey" } : {}) },
        ExpressionAttributeValues: values,
      }));
    } catch (err) {
      if (err?.name !== "ConditionalCheckFailedException") throw err;
      if (scope) throw new RevokeRetryConflictError();
    }
  }

  // 표식 쓰기 자체가 실패하면 표식은 빠진다. 원래 오류는 호출자가 그대로 던진다(성공 처리하지 않는다).
  async markRevokeRetryBestEffort(grantId, opts = {}) {
    try {
      await this.markRevokeRetry(grantId, opts);
    } catch (err) {
      // 표식 충돌은 삼키지 않는다. 다른 요청의 표식이 있어 새 요청을 재시도로 남기지 못했다는 뜻이다(O472-02 (c)).
      if (err instanceof RevokeRetryConflictError) throw err;
      // 그 밖의 표식 실패는 재시도 기록만 빠뜨린다. 폐기 실패 자체는 호출자가 오류로 닫는다.
      // 운영자가 알 수 있게 오류 종류만 남긴다(RPL-517). 식별자와 오류 원문은 넣지 않는다. 이 신호가 기록을 되살리지는 않는다.
      try {
        const name = err?.cause?.name ?? err?.name; // 저장소 오류로 감싸여 오면 원래 이름을 쓴다
        console.log(JSON.stringify({ level: "error", event: "revoke_retry_mark_failed", errorName: /^[A-Za-z]{1,64}$/.test(name ?? "") ? name : "unknown" }));
      } catch { /* 기록 실패가 응답을 바꾸지 않는다 */ }
    }
  }

  // 예약 재처리는 progress와 rows를 준다. 한 번에 rows개까지만 보고, 다 본 위치를 progress.after에 남긴다. 끝까지 봤으면 true다.
  // grant가 폐기된 뒤에만 부르므로 새 토큰은 생기지 않는다. 그래서 이미 본 위치 앞을 다시 보지 않아도 된다.
  async cleanupGrantTokens(grantId, { progress = {}, rows, check = () => {} } = {}) {
    let startKey = progress.after === undefined ? undefined : { grantId, pk: progress.after };
    do {
      check();
      const res = await this.send(new this.c.QueryCommand({
        TableName: this.tableName,
        IndexName: "grantId-index",
        KeyConditionExpression: "#g = :g",
        ExpressionAttributeNames: { "#g": "grantId" },
        ExpressionAttributeValues: { ":g": grantId },
        ExclusiveStartKey: startKey,
        ...(rows === undefined ? {} : { Limit: rows }),
      }));
      for (const item of res?.Items ?? []) {
        if (String(item.pk).startsWith("Grant#") || String(item.pk).startsWith("RevokeRetry#")) continue;
        check();
        // 소비된 RT는 지우지 않으므로 삭제도 보내지 않는다. 조건에 걸린 삭제도 쓰기 용량을 쓰고, 오래 쓴 연결에는 이런 기록이 많다(RPL-448).
        const row = await this.rawGet(item.pk);
        if (row === undefined || row.consumed !== undefined) { progress.after = item.pk; continue; }
        // R9-M01: 소비된 RT는 재사용 탐지 증거(계약 §4.5 보존)이므로 정리 대상이 아니다. 조회와 삭제 사이의 소비도 조건으로 막는다.
        try {
          await this.send(new this.c.DeleteCommand({
            TableName: this.tableName,
            Key: { pk: item.pk },
            ConditionExpression: "attribute_not_exists(#consumed)",
            ExpressionAttributeNames: { "#consumed": "consumed" },
          }));
        } catch (err) {
          if (err?.name !== "ConditionalCheckFailedException") throw err; // 소비된 기록: 보존
        }
        progress.after = item.pk; // 색인을 이어 읽는 키는 (grantId, pk)뿐이라 어느 행에서든 이어 갈 수 있다
      }
      startKey = res?.LastEvaluatedKey;
      if (startKey) progress.after = startKey.pk;
      if (startKey && rows !== undefined) return false;
    } while (startKey);
    return true;
  }

  async revokeByGrantId(grantId) {
    // /revoke 범위에서는 제시된 토큰(destroy)만 지운다. grant 전체 폐기는 하지 않는다.
    if (revocationScope.getStore() === true) return;
    return this.revokeGrantRecord(grantId);
  }

  async findByUid(uid) {
    if (this.hashed) throw new Error("해시 모델은 findByUid를 지원하지 않는다");
    return this.findOneByIndex("uid-index", "uid", uid);
  }

  async findByUserCode(userCode) {
    if (this.hashed) throw new Error("해시 모델은 findByUserCode를 지원하지 않는다");
    return this.findOneByIndex("userCode-index", "userCode", userCode);
  }

  async findOneByIndex(indexName, attr, value) {
    const res = await this.send(new this.c.QueryCommand({
      TableName: this.tableName,
      IndexName: indexName,
      KeyConditionExpression: "#a = :v",
      ExpressionAttributeNames: { "#a": attr },
      ExpressionAttributeValues: { ":v": value },
      Limit: 1,
    }));
    const item = res?.Items?.[0];
    if (!item) return undefined;
    return { ...item.payload, ...(item.consumed !== undefined ? { consumed: item.consumed } : {}), ...(item.revokeRequested !== undefined ? { revokeRequested: true } : {}) };
  }

  // 재사용 확인 시 grantId를 얻는다. 조회는 상한 재시도한다. 끝내 스로틀이면 find가 남긴 힌트를 쓰고,
  // 힌트도 없으면 던진다(503, grant 미폐기). 폐기할 대상을 모르는 상태를 성공으로 취급하지 않는다.
  async reuseGrantId(pk) {
    try {
      const rec = await withBoundedRetry(() => this.rawGet(pk), this.retry);
      return rec?.grantId ?? reuseGrantHints.get(pk);
    } catch (err) {
      const hint = reuseGrantHints.get(pk);
      if (hint) return hint;
      throw err;
    }
  }

  async rawGet(pk) {
    const res = await this.send(new this.c.GetCommand({ TableName: this.tableName, Key: { pk }, ConsistentRead: true }));
    return res?.Item;
  }
}

/**
 * 검증 경로(MCP 리소스 서버)용 읽기 전용 저장소. 쓰기 명령을 갖지 않는다(§4.7 권한).
 * 모든 조회는 ConsistentRead이고, 실패는 그대로 던진다(verify-access가 503으로 닫는다).
 */
export function createDynamoReadStore({ client, commands, tableName, accountStatusTable }) {
  if (!client || typeof client.send !== "function") throw new Error("DynamoDB 클라이언트 주입이 없다");
  const get = async (table, key) => {
    try {
      const res = await client.send(new commands.GetCommand({ TableName: table, Key: key, ConsistentRead: true }));
      return res?.Item;
    } catch (err) {
      // 계정·토큰·grant 읽기 실패는 모두 503으로 닫는다("없음"으로 보지 않는다). 행 없음은 호출자가 거부로 판정한다.
      throw new StorageUnavailableError(err);
    }
  };
  return {
    getAccessRecord: (accessHash) => get(tableName, { pk: `AccessToken#${accessHash}` }),
    getGrant: (grantId) => get(tableName, { pk: `Grant#${grantId}` }),
    getAccountStatus: (accountId) => get(accountStatusTable, { accountId }),
  };
}

// 폐기 확정 판단(계약 §17.2.c 표식 확정 규칙): grant가 없거나 revoked=true면 확정이다.
// 읽지 못하면(스로틀 등) 확정이 아니다. 호출자는 그 경우 표식에 TTL을 두지 않는다.
// grant 항목이 남아 있는지 강한 일관성으로 본다. 읽기 실패는 던진다.
async function grantPresent(adapter, tableName, grantId) {
  const res = await adapter.send(new adapter.c.GetCommand({ TableName: tableName, Key: { pk: grantPk(grantId) }, ConsistentRead: true }));
  return res?.Item !== undefined;
}

async function grantRevokedOrAbsent(adapter, tableName, grantId) {
  try {
    const res = await adapter.send(new adapter.c.GetCommand({
      TableName: tableName, Key: { pk: grantPk(grantId) }, ConsistentRead: true,
    }));
    return !res?.Item || res.Item.revoked === true;
  } catch {
    return false;
  }
}

// 경보 로그 기록이 실패하면 stuckLoggedAt을 풀어 다음 실행이 다시 남기게 한다.
async function releaseStuckAlarm(adapter, tableName, pk) {
  try {
    await adapter.send(new adapter.c.UpdateCommand({
      TableName: tableName,
      Key: { pk },
      UpdateExpression: "REMOVE #sl",
      ConditionExpression: "attribute_exists(#pk)",
      ExpressionAttributeNames: { "#sl": "stuckLoggedAt", "#pk": "pk" },
    }));
  } catch (err) {
    if (err?.name !== "ConditionalCheckFailedException") throw err;
  }
}

// 경보를 표식당 1회만 남기도록 stuckLoggedAt을 조건부로 기록한다. 이미 기록돼 있으면 false다.
async function claimStuckAlarm(adapter, tableName, pk, at) {
  try {
    await adapter.send(new adapter.c.UpdateCommand({
      TableName: tableName,
      Key: { pk },
      UpdateExpression: "SET #sl = :t",
      ConditionExpression: "attribute_exists(#pk) AND attribute_not_exists(#sl)",
      ExpressionAttributeNames: { "#sl": "stuckLoggedAt", "#pk": "pk" },
      ExpressionAttributeValues: { ":t": at },
    }));
    return true;
  } catch (err) {
    if (err?.name === "ConditionalCheckFailedException") return false;
    throw err;
  }
}

// 처음 읽은 표식이 그대로일 때만 쓰는 조건. 모든 표식 쓰기는 버전(ver)을 올린다. 버전이 없던 표식은 없음으로 확인한다.
function sameMarkerCondition(marker) {
  const hasVer = Number.isInteger(marker.ver);
  return {
    expression: `attribute_exists(#pk) AND ${hasVer ? "#ver = :seen" : "attribute_not_exists(#ver)"}`,
    names: { "#pk": "pk", "#ver": "ver" },
    values: hasVer ? { ":seen": marker.ver } : {},
  };
}

// 표식의 순서를 뒤로 미룬다. 실패가 아니므로 시도 횟수는 그대로다. after를 주면 토큰 정리를 이어 갈 위치도 남기고 ttl을 갱신한다(폐기 확정 뒤에만 준다).
// 그 사이 다른 쪽이 표식을 바꿨거나 지웠으면 아무것도 쓰지 않고 null이다. 썼으면 새 버전이다.
async function postponeMarker(adapter, tableName, pk, marker, { nextAt, cleanup = null, final = false }) {
  const same = sameMarkerCondition(marker);
  const names = { ...same.names, "#nx": "nextAt" };
  const values = { ...same.values, ":next": nextAt, ":z": 0, ":one": 1 };
  let expr = "SET #nx = :next, #ver = if_not_exists(#ver, :z) + :one";
  if (cleanup) {
    names["#ttl"] = "ttl";
    values[":ttl"] = cleanup.ttl;
    expr += ", #ttl = :ttl";
    if (cleanup.after !== undefined) {
      names["#ca"] = "cleanupAfter";
      values[":ca"] = cleanup.after;
      expr += ", #ca = :ca";
    }
  }
  try {
    await adapter.send(new adapter.c.UpdateCommand({
      TableName: tableName, Key: { pk }, UpdateExpression: expr, ConditionExpression: same.expression,
      ExpressionAttributeNames: names, ExpressionAttributeValues: values,
    }), { final });
  } catch (err) {
    if (err?.name === "ConditionalCheckFailedException") return null;
    throw err;
  }
  return (Number.isInteger(marker.ver) ? marker.ver : 0) + 1;
}

/**
 * RevokeRetry 표식을 처리한다(RPL-448 Lane C). 순수 함수다. 상시 실행기, 큐, 메시징을 쓰지 않는다.
 * 호출자는 후보 grantId 목록을 준다. 표식 전체를 열거하지 않는다(Scan·표식 전용 인덱스는 §17.3 권한 밖이라 쓰지 않는다).
 *
 * 한 grant의 순서: 표식 조회(ConsistentRead) → 다음 시각 확인 → grant revoked 조건부 확정 → 토큰 정리 → 표식 삭제.
 * 멱등: 표식이 없으면 건너뛴다. 동시 실행이면 같은 작업을 중복으로 하지만 각 단계는 다시 실행해도 안전하다(리스 없음).
 * 실패: 폐기 쓰기나 정리가 실패하면 성공으로 치지 않는다. 표식에 시도 횟수, 다음 시각, 마지막 오류 이름을 남긴다.
 *       지연은 base × 2^시도횟수로 늘리고 cap에서 멈춘다. 실패는 던지지 않고 summary.failed로 센다.
 * 표식 갱신마저 실패하면 드레인을 중단하고 던진다. 표식은 그대로 남아 다음 호출이 다시 처리한다.
 * TTL(계약 §17.2.c): 폐기 확정(grant revoked=true 또는 grant 없음)이면 실패 갱신마다 7일 ttl을 갱신한다.
 *   확정이 아니면 grant를 다시 읽어 판단하고, 확정이 아니거나 읽지 못하면 기존 ttl을 REMOVE한다. 미확정 표식은 ttl로 사라지지 않는다.
 * 정체 경보: 시도 횟수가 stuckAttempts 이상이면 revoke_retry_stuck 로그를 표식당 1회 남긴다(stuckLoggedAt 조건부 기록).
 *   경보 기록 오류나 log 함수 예외는 drain을 멈추지 않는다. summary.alarmFailed로 집계하고, 로그가 나가지 못했으면
 *   stuckLoggedAt을 풀어 다음 실행이 다시 시도하게 한다. 풀기도 실패하면 그 경보는 빠질 수 있다(알려진 한계).
 * 범위가 깨진 표식: 폐기도 삭제도 하지 않고 다음 시각만 미룬다. 앞자리를 계속 차지해 정상 표식을 막지 않게 한다.
 * turn(예약 실행만 준다): { rows, check, carry }. 토큰 정리를 rows개씩 나눠 하고, 남았으면 위치를 표식에 저장하고 다음 표식에 차례를 넘긴다.
 *   carry는 이번 실행이 이어 갈 표식(grantId → 저장한 버전)이다. 폐기는 이미 확정됐으므로 다시 쓰지 않는다.
 *   실행 시간이 끝나도 폐기가 확정된 표식은 위치와 다음 시각을 저장한 뒤 RunBudgetExceeded를 던진다. 저장에 실패하면 표식은 원래대로 남는다.
 * summary: { examined, done, absent, deferred, failed, stuck, alarmFailed, throttled, raced, invalidScope, lastError? }. lastError는 마지막 실패의 오류 이름이다.
 */
export async function drainRevokeRetries({
  client, commands, tableName, grantIds, limit = 10,
  now = () => Math.floor(Date.now() / 1000),
  retry = {},
  backoff = { baseSeconds: REVOKE_RETRY_BASE_SECONDS, capSeconds: REVOKE_RETRY_CAP_SECONDS },
  stuckAttempts = REVOKE_RETRY_STUCK_ATTEMPTS,
  log = (rec) => console.log(JSON.stringify(rec)),
  writeGate = null,
  turn = null,
}) {
  if (!client || typeof client.send !== "function") throw new Error("DynamoDB 클라이언트 주입이 없다");
  for (const name of ["GetCommand", "UpdateCommand", "DeleteCommand"]) {
    if (typeof commands?.[name] !== "function") throw new Error(`DynamoDB 명령 주입이 없다: ${name}`);
  }
  if (typeof tableName !== "string" || tableName === "") throw new Error("테이블 이름 주입이 없다");
  if (!Array.isArray(grantIds)) throw new Error("grantIds 배열이 필요하다");
  if (!Number.isInteger(limit) || limit < 0) throw new Error("limit는 0 이상의 정수여야 한다");
  if (!Number.isInteger(stuckAttempts) || stuckAttempts < 1) throw new Error("stuckAttempts는 1 이상의 정수여야 한다");
  if (typeof log !== "function") throw new Error("log는 함수여야 한다");

  const adapter = new DynamoAdapter({
    model: "Grant", client, commands, tableName, now, clockSkewSeconds: 0,
    retry: { sleep: realSleep, random: Math.random, ...DEFAULT_RETRY, ...retry },
    writeGate,
  });
  // stuck: 이번 drain에서 시도 횟수가 stuckAttempts 이상인 표식 수. 포기하지 않고 계속 처리 대상으로 둔다.
  // throttled: 스로틀로 실패한 후보 수. 호출자(예약 실행)는 이 값이 나오면 남은 후보를 다음 실행으로 미룬다.
  // raced: 삭제 직전에 표식이 바뀌어 지우지 않은 수. 다음 실행이 다시 판정한다.
  const summary = { examined: 0, done: 0, absent: 0, deferred: 0, failed: 0, stuck: 0, alarmFailed: 0, throttled: 0, raced: 0, invalidScope: 0 };

  for (const grantId of [...new Set(grantIds)].slice(0, limit)) {
    const heldVer = turn?.carry.get(grantId);
    turn?.carry.delete(grantId);
    if (heldVer === undefined) summary.examined += 1;
    const pk = revokeRetryPk(grantId);
    // 1) 표식 조회. 강한 일관성으로 읽는다.
    const res = await adapter.send(new commands.GetCommand({ TableName: tableName, Key: { pk }, ConsistentRead: true }));
    const marker = res?.Item;
    if (!marker) { summary.absent += 1; continue; }
    const seenAttempts = Number.isInteger(marker.attempts) ? marker.attempts : 0;
    // 2) 다음 시각 전이면 건너뛴다.
    //    이번 실행이 방금 미룬 표식은 버전이 그대로일 때만 이어 간다.
    const held = heldVer !== undefined && marker.ver === heldVer;
    if (!held && typeof marker.nextAt === "number" && marker.nextAt > now()) {
      summary.deferred += 1;
      if (seenAttempts >= stuckAttempts) summary.stuck += 1;
      continue;
    }
    // 0) 재시도 이유를 먼저 본다(O472-02). 범위가 불완전하거나 이유를 알 수 없으면 폐기하지 않는다.
    //    범위 없이 폐기하면(unscoped) 해제 범위를 넘어 Grant를 지우게 된다(계약 #100 위반). 표식은 그대로 두고 경보만 남긴다.
    const plan = retryScopeOf(marker);
    if (!plan.ok) {
      summary.invalidScope += 1;
      try {
        log({ level: "error", event: "revoke_retry_invalid_scope", grantIdHash: sha256Hex(grantId), retryReason: marker.retryReason ?? null, at: now() });
      } catch {
        summary.alarmFailed += 1;
      }
      try {
        if (await postponeMarker(adapter, tableName, pk, marker, { nextAt: now() + backoff.capSeconds }) === null) summary.raced += 1;
      } catch (err) {
        if (err instanceof RunBudgetExceeded) throw err;
        summary.failed += 1;
        summary.lastError = errorNameOf(err);
        if (isThrottleLike(err)) summary.throttled += 1;
      }
      continue;
    }
    const progress = { after: nonEmptyString(marker.cleanupAfter) ? marker.cleanupAfter : undefined };
    const saveProgress = async (final) => {
      const ver = await postponeMarker(adapter, tableName, pk, marker, {
        nextAt: now() + backoff.baseSeconds, cleanup: { after: progress.after, ttl: now() + REVOKE_RETRY_TTL_SECONDS }, final,
      });
      if (ver === null) summary.raced += 1;
      else turn.carry.set(grantId, ver);
    };
    // 폐기 확정 여부. 3)에서 revoked를 확정한 뒤에만 true가 된다. TTL은 이 값이 true일 때만 붙인다.
    let revokeConfirmed = false;
    let outOfScope = false;
    try {
      // 3) grant revoked 확정. 표식에 범위가 있으면 직접 폐기와 같은 범위 조건으로만 폐기한다(O472-02).
      //    grant가 없으면 폐기할 대상이 없으므로 정리만 한다. 범위 밖 grant는 건드리지 않고 표식만 정리한다.
      const range = plan.range;
      try {
        if (!held) await adapter.send(new commands.UpdateCommand(revokeUpdateInput(tableName, grantId, range)));
        revokeConfirmed = true;
      } catch (err) {
        if (err?.name !== "ConditionalCheckFailedException") throw err;
        if (range && await grantPresent(adapter, tableName, grantId)) outOfScope = true;
        else revokeConfirmed = true; // grant가 없다: 확정으로 본다(계약 §17.2.c)
      }
      // 4) 토큰 정리(grantId-index 질의 후 삭제). 실패하면 던진다. 범위 밖이면 건너뛴다.
      if (!outOfScope) {
        const finished = await adapter.cleanupGrantTokens(grantId, turn ? { progress, rows: turn.rows, check: turn.check } : { progress });
        if (!finished) {
          await saveProgress(false);
          continue;
        }
      }
      // 5) 표식 삭제. 처음 읽은 버전이 그대로일 때만 지운다.
      //    그 사이 요청 경로가 표식을 갱신했다면 지우지 않고 다음 실행에 넘긴다(raced).
      // 버전 비교만 쓴다. 같은 초 안의 쓰기도 버전이 올라 있으므로 놓치지 않는다.
      const same = sameMarkerCondition(marker);
      try {
        await adapter.send(new commands.DeleteCommand({
          TableName: tableName,
          Key: { pk },
          ConditionExpression: same.expression,
          ExpressionAttributeNames: same.names,
          ...(Object.keys(same.values).length > 0 ? { ExpressionAttributeValues: same.values } : {}),
        }));
        summary.done += 1;
      } catch (e3) {
        if (e3?.name !== "ConditionalCheckFailedException") throw e3;
        summary.raced += 1;
      }
    } catch (err) {
      // 예산 초과는 실패가 아니다. 호출자가 다음 실행으로 미룬다.
      // 폐기가 확정된 표식은 뒤로 미뤄 다른 표식이 먼저 처리되게 한다. 폐기 전에 멈췄으면 그대로 두어 다음 실행이 먼저 폐기하게 한다.
      if (err instanceof RunBudgetExceeded) {
        if (turn && revokeConfirmed) {
          try {
            await saveProgress(true);
          } catch (saveErr) {
            err.postponeError = errorNameOf(saveErr); // 표식은 그대로다. 다음 실행이 다시 처리한다.
          }
        }
        throw err;
      }
      // 실패는 던지지 않고 센다. 표식에 시도 횟수·다음 시각·마지막 오류를 한 번의 조건부 갱신으로 남긴다.
      summary.failed += 1;
      summary.lastError = errorNameOf(err);
      if (isThrottleLike(err)) summary.throttled += 1;
      const attempts = seenAttempts;
      const newAttempts = attempts + 1;
      const delay = Math.min(backoff.capSeconds, backoff.baseSeconds * 2 ** attempts);
      // TTL: 확정이면 갱신, 미확정이면 제거. 미확정 표식은 ttl로 사라지면 안 된다(계약 §17.2.c).
      const confirmed = revokeConfirmed || await grantRevokedOrAbsent(adapter, tableName, grantId);
      const names = { "#a": "attempts", "#nx": "nextAt", "#le": "lastError", "#pk": "pk", "#ttl": "ttl", "#rp": "retryPending", "#ver": "ver" };
      const values = {
        ":n": newAttempts,
        ":next": now() + delay,
        ":e": errorNameOf(err),
        ":p": REVOKE_RETRY_PENDING,
        ":z": 0,
        ":one": 1,
      };
      let expr = "SET #a = :n, #nx = :next, #le = :e, #rp = :p, #ver = if_not_exists(#ver, :z) + :one";
      if (progress.after !== undefined) {
        names["#ca"] = "cleanupAfter"; // 여기까지는 정리가 끝났다. 다음 시도는 그 뒤부터 한다.
        values[":ca"] = progress.after;
        expr += ", #ca = :ca";
      }
      if (confirmed) {
        values[":ttl"] = now() + REVOKE_RETRY_TTL_SECONDS;
        expr += ", #ttl = :ttl";
      } else {
        expr += " REMOVE #ttl";
      }
      let wrote = false;
      try {
        await adapter.send(new commands.UpdateCommand({
          TableName: tableName,
          Key: { pk },
          UpdateExpression: expr,
          ConditionExpression: "attribute_exists(#pk)",
          ExpressionAttributeNames: names,
          ExpressionAttributeValues: values,
        }));
        wrote = true;
      } catch (e2) {
        // 표식이 그 사이 사라졌다면 다른 실행이 끝낸 것이다.
        if (e2?.name !== "ConditionalCheckFailedException") throw e2;
      }
      if (wrote && newAttempts >= stuckAttempts) {
        summary.stuck += 1;
        // 경보는 표식당 1회다. stuckLoggedAt을 조건부로 한 번만 쓰고, 성공한 실행만 로그를 남긴다(동시 실행에도 1회).
        // 경보 실패는 drain을 멈추지 않는다(F2). 기록이 안 됐으면 다음 실행이 다시 시도한다.
        let claimed = false;
        try {
          claimed = await claimStuckAlarm(adapter, tableName, pk, now());
        } catch (e) {
          if (e instanceof RunBudgetExceeded) throw e;
          summary.alarmFailed += 1;
        }
        if (claimed) {
          try {
            log({
              level: "warn",
              event: "revoke_retry_stuck",
              grantIdHash: sha256Hex(grantId),
              attempts: newAttempts,
              lastError: values[":e"],
              at: now(),
            });
          } catch {
            summary.alarmFailed += 1;
            await releaseStuckAlarm(adapter, tableName, pk).catch(() => {});
          }
        }
      }
    }
  }
  return summary;
}
