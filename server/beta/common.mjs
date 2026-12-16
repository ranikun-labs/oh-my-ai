// Dev AI 베타 신청·초대 공용 헬퍼 (RPL-464).
//
// 이 모듈은 순수 라이브러리다. HTTP 엔드포인트·Lambda 진입점·SQS·EventBridge·테이블 정의·IAM을 만들지 않는다.
// 이 파일을 어디서도 import하지 않는 동안 베타 기능은 꺼진 상태다. 연결은 뒤 단계 PR의 몫이다.
// DynamoDB 클라이언트·명령 클래스·테이블 이름은 호출자가 주입한다(server/oauth/dynamo-adapter.mjs와 같은 방식).
//
// 저장 규칙:
//   - 신청 레코드 pk = "BetaApplication#" + sha256(정규화 이메일). 이메일 원문은 키에 쓰지 않는다.
//   - 초대 토큰 조회 항목 pk = "BetaInviteToken#" + sha256(토큰). 토큰 원문은 어디에도 저장하지 않는다.
//   - 발송 기록 pk = "BetaInviteSend#" + sha256(신청 ID). 신청 1건당 1개다. 세대 순서 비교는 하지 않는다.
//
// 범위 밖(중요): 이메일 주소가 같다는 이유로 기존 계정과 자동 결합하지 않는다.
//   계정 결합은 이 모듈 범위가 아니다. 가입 흐름이 별도로 판단한다.
import crypto from "node:crypto";

export const EMAIL_MAX_LENGTH = 254;
export const NAME_MAX_LENGTH = 100;
export const INTRODUCTION_MAX_LENGTH = 500;
export const DECISION_REF_MAX_LENGTH = 200;

export const APPLICATION_STATUS = Object.freeze({
  PENDING: "pending",
  APPROVED: "approved",
  REJECTED: "rejected",
});

// 입력 오류. 메시지에는 입력값(이메일 등 개인정보·토큰)을 넣지 않는다.
export class BetaInputError extends Error {
  constructor(message) {
    super(message);
    this.name = "BetaInputError";
  }
}

export const nowSeconds = () => Math.floor(Date.now() / 1000);

export function sha256Hex(value) {
  return crypto.createHash("sha256").update(String(value), "utf8").digest("hex");
}

/** 이메일 정규화: 앞뒤 공백 제거 + 소문자. 형식이 맞지 않으면 던진다(값은 메시지에 넣지 않는다). */
export function normalizeEmail(raw) {
  if (typeof raw !== "string") throw new BetaInputError("이메일 형식이 아니다");
  const email = raw.trim().toLowerCase();
  if (email.length === 0 || email.length > EMAIL_MAX_LENGTH || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new BetaInputError("이메일 형식이 아니다");
  }
  return email;
}

export function validateText(value, { field, max, required }) {
  if (value === undefined || value === null || value === "") {
    if (required) throw new BetaInputError(`${field}이(가) 비어 있다`);
    return "";
  }
  if (typeof value !== "string") throw new BetaInputError(`${field} 형식이 아니다`);
  const trimmed = value.trim();
  if (required && trimmed.length === 0) throw new BetaInputError(`${field}이(가) 비어 있다`);
  if (trimmed.length > max) throw new BetaInputError(`${field} 길이 상한(${max})을 넘었다`);
  return trimmed;
}

export const emailKey = (email) => sha256Hex(email);
export const applicationPk = (email) => `BetaApplication#${emailKey(email)}`;
export const tokenLookupPk = (tokenHash) => `BetaInviteToken#${tokenHash}`;
export const signupTicketPk = (ticketHash) => `BetaSignupTicket#${ticketHash}`;
// 발송 기록 pk는 신청 ID(applicationId)의 해시다(R7 MAJOR-01). 신청마다 기록이 갈라지므로 옛 신청의 작업이 새 신청 기록을 건드릴 수 없다.
export const sendRecordPk = (applicationId) => `BetaInviteSend#${sha256Hex(applicationId)}`;
// 세대 결합 판정(단일 출처, D475 R6-m01): 읽은 신청 세대와 현재 기록의 세대가 같은지 본다. 재조회 판정에 이 함수만 쓴다.
export const sameGeneration = (item, applicationId) =>
  typeof applicationId === "string" && applicationId !== "" && item?.applicationId === applicationId;
// 쓰기 조건에 넣는 세대 조건(같은 판정의 조건식 형태). 조건 문자열에 이어 붙이고 names·values를 합쳐 쓴다.
export const generationCondition = (applicationId) => ({
  condition: "#applicationId = :aid",
  names: { "#applicationId": "applicationId" },
  values: { ":aid": applicationId },
});

// 가입 티켓 TTL(24시간). Owner 채택 2026-12-14.
export const SIGNUP_TICKET_TTL_SECONDS = 24 * 60 * 60;

// 만료 판정 여유(초). Owner 결정 RPL-464: 만료는 "만료 시각 > 판정 시각 + δ"로 본다.
// δ는 서버가 시각을 읽은 뒤 DB 커밋까지의 지연 상한, 시계 오차, 시간 단위 절삭을 덮는 안전 여유다.
// 미확정: 30초는 초기 후보값이며 확정된 안전 상한이 아니다. P1 실측 증명 전까지 B-M01·B-M02 활성화 차단.
// OAuth W_max와는 다른 값이므로 공유하지 않는다.
export const EXPIRY_GRACE_SECONDS = 30;
/** 쓰기 조건에 넣는 한계 시각. 조건은 "만료 시각 > 이 값"이다. */
export const expiryLimit = (at) => at + EXPIRY_GRACE_SECONDS;
/** 모든 만료 판정의 단일 기준. at은 서버가 판정 직전에 읽은 시각이다. */
export const isLive = (at, expiresAt) => expiryLimit(at) < expiresAt;

// 쓰기 클라이언트의 SDK 자동 재시도 확인(fail-closed). #450 consent-store와 같은 판독 규칙이다.
// 재시도가 켜져 있으면 판정 뒤 재전송이 δ를 넘겨 만료 뒤에 커밋될 수 있다. 그래서 조건부 쓰기 전에 실효 재시도 수가 1인지 본다.
// 함수(Provider)는 await로 실제 값을 읽고, 판독할 수 없거나 1이 아니면 거부한다. 결과(실패 포함)는 클라이언트마다 캐시해 계속 같은 판정을 쓴다.
// 주의: 이 확인은 설정값만 본다. 요청 전달 지연과 DynamoDB 커밋 지연의 실측(P1)은 여전히 필요하다. 그 전까지 활성화 차단.
const verifiedClients = new WeakMap();
const resolveSetting = async (setting) => (typeof setting === "function" ? await setting() : setting);
async function readEffectiveAttempts(client) {
  const cfg = client?.config;
  if (cfg?.maxAttempts === undefined) throw new Error("maxAttempts 미설정(판독 불가)");
  if ((await resolveSetting(cfg.maxAttempts)) !== 1) throw new Error("실효 maxAttempts가 1이 아니다");
  if (cfg.retryStrategy !== undefined) {
    const strategy = await resolveSetting(cfg.retryStrategy);
    if ((await resolveSetting(strategy?.maxAttempts)) !== 1) throw new Error("retryStrategy의 실효 maxAttempts가 1이 아니거나 판독할 수 없다");
  }
}
/** true면 이 클라이언트로 조건부 쓰기를 해도 된다. false면 호출자는 쓰기 없이 client_unverified로 거부한다. */
export function verifyNoRetryClient(client) {
  if (!verifiedClients.has(client)) {
    verifiedClients.set(client, readEffectiveAttempts(client).then(() => true, () => false));
  }
  return verifiedClients.get(client);
}

/** 재시도 확인에 실패한 클라이언트로 쓰기를 시도하면 던진다. createTable의 모든 쓰기가 첫 전송 전에 이것을 거친다(백스톱). */
export class ClientUnverifiedError extends Error {
  constructor() {
    super("쓰기 클라이언트의 SDK 재시도 설정을 확인하지 못했다(client_unverified)");
    this.name = "ClientUnverifiedError";
  }
}

// 소유 증명 규칙(중요): applicationId는 결합 키일 뿐이고 소유 증명이 아니다.
//   소유 증명 = 유효한 가입 티켓 해시(현재 세대) + Identity가 돌려준 accountId.
//   applicationId는 로그·URL·응답에 노출될 수 있는 값으로 보고, 그것만으로는 가입 완료가 되지 않는다.

// 신청 기준 가입 진행 상태. consumed(초대 토큰 소비, consumedAt으로 표시) → signup_pending → signed_up 순서로만 바뀐다.
// 개인정보 보존 상한(Jira RPL-464 코멘트 11555, Main 확인 2026-12-15). 결정 뒤 또는 가입 완료 뒤 최대 90일.
// DynamoDB TTL 속성 이름. 삭제는 지연 삭제라 "정확히 90일"을 보장하지 않는다. 상한은 TTL과 정리 절차로 맞춘다.
export const RETENTION_SECONDS = 90 * 24 * 60 * 60;
// 대기 신청 보관 상한(RPL-464 Jira 코멘트 11623·11624, Owner 결정 2026-12-16): 생성 뒤 최대 30일.
// 논리 만료는 pendingExpiresAt으로 모든 읽기·승인에서 강제한다. TTL은 비동기 물리 삭제 후보일 뿐이다.
export const PENDING_RETENTION_SECONDS = 30 * 24 * 60 * 60;
export const TTL_ATTRIBUTE = "ttl";
/** 대기 신청이 논리적으로 만료됐는지. 만료 시각에 도달하면(>=) 만료다. */
export const isPendingExpired = (item, at) => item?.status === "pending" && typeof item.pendingExpiresAt === "number" && at >= item.pendingExpiresAt;
// 승인 신청의 90일 보관 상한(결정 시각 + RETENTION_SECONDS) 단일 판정(RPL-464 m01). 최초 발급·수동 재발급·재발송이 같이 쓴다.
// 결정 시각이 없으면 보수적으로 상한 초과로 본다. 대기 신청 30일 만료(pendingExpiresAt)와는 별개다.
export const isRetentionExpired = (item, at) => typeof item?.decidedAt !== "number" || at >= item.decidedAt + RETENTION_SECONDS;
// 쓰기 조건에 넣는 상한 검사. 쓰기 직전에 읽은 시각(writeAt)으로 만든다. isRetentionExpired의 역(decidedAt > writeAt - R)이다.
export const retentionCondition = (writeAt) => ({
  condition: "#decidedAt > :retentionFloor",
  names: { "#decidedAt": "decidedAt" },
  values: { ":retentionFloor": writeAt - RETENTION_SECONDS },
});

export const SIGNUP_STATE = Object.freeze({
  PENDING: "signup_pending",
  SIGNED_UP: "signed_up",
});

// 계정 ID 형식. Identity가 돌려준 값만 기록하고, 형식이 다르면 저장하지 않는다(이메일 등 개인정보가 섞이는 것을 막는다).
// 계약(#103 §3.11.6, Owner D-6): 다섯 값을 서로 합치지 않는다. none은 reserveSignup 재시도 경로 전용이다.
export const SIGNUP_IDENTITY_STATES = Object.freeze(new Set(["none", "not_started", "in_progress", "completed", "unknown"]));
export const ACCOUNT_ID_FORMAT = /^[A-Za-z0-9_-]{1,128}$/;

export function isConditionFailed(err) {
  return err?.name === "ConditionalCheckFailedException";
}

/**
 * 테이블 접근 최소 래퍼. 모든 읽기는 ConsistentRead(강한 일관성)로 한다.
 * 쓰기 조건 실패는 isConditionFailed로 구분해 호출자가 "이미 처리됨"을 판단하게 한다.
 */
/**
 * 트랜잭션 취소 사유 분류(D475 m01). 항목 중 조건 실패가 하나라도 있으면 "condition"이다(아무것도 쓰이지 않았다).
 * 조건 실패가 없고 일시 충돌만 있으면 "conflict"(같은 입력으로 다시 보낼 수 있다). 그 밖은 "other"(그대로 던진다).
 * 처리량 취소가 섞여도 조건 실패가 있으면 "condition"이다. 쓰기가 없었다는 사실은 같기 때문이다.
 */
export function classifyCancellation(reasons) {
  const codes = reasons.map((r) => r?.Code);
  if (codes.includes("ConditionalCheckFailed")) return "condition";
  if (codes.includes("TransactionConflict")) return "conflict";
  return "other";
}

export function createTable({ client, commands, tableName }) {
  if (!client || typeof client.send !== "function") throw new Error("DynamoDB 클라이언트 주입이 없다");
  for (const name of ["GetCommand", "PutCommand", "UpdateCommand"]) {
    if (typeof commands?.[name] !== "function") throw new Error(`DynamoDB 명령 주입이 없다: ${name}`);
  }
  if (typeof tableName !== "string" || tableName === "") throw new Error("테이블 이름 주입이 없다");

  // 적용 범위: 이 테이블 래퍼의 모든 쓰기(putIfAbsent, updateIf)는 첫 전송 전에 재시도 확인을 거친다. 읽기(get)는 재시도해도 상태를 바꾸지 않으므로 확인하지 않는다.
  const requireNoRetry = async () => {
    if (!(await verifyNoRetryClient(client))) throw new ClientUnverifiedError();
  };

  // 트랜잭션 공통 경로. 같은 항목에 걸린 일시적 충돌(TransactionConflict)은 같은 입력으로 최대 3회까지 다시 보낸다.
  // 조건 실패는 아무것도 쓰이지 않은 것이므로 {applied:false}다. 그 밖의 오류는 그대로 던진다.
  const TRANSACT_ATTEMPTS = 3;
  // 호출자가 자기 재시도 예산을 가진 경우 maxAttempts: 1로 한 번만 보낸다(중첩 재시도 금지, Dm01).
  async function transact(transactItems, { maxAttempts = TRANSACT_ATTEMPTS } = {}) {
    await requireNoRetry();
    if (typeof commands.TransactWriteCommand !== "function") throw new Error("DynamoDB 명령 주입이 없다: TransactWriteCommand");
    for (let attempt = 1; ; attempt += 1) {
      try {
        await client.send(new commands.TransactWriteCommand({ TransactItems: transactItems }));
        return { applied: true };
      } catch (err) {
        const reasons = err?.CancellationReasons;
        if (err?.name === "TransactionCanceledException" && Array.isArray(reasons)) {
          const kind = classifyCancellation(reasons);
          if (kind === "condition") return { applied: false };
          if (kind === "conflict" && attempt < maxAttempts) continue;
        }
        throw err;
      }
    }
  }

  return {
    async get(pk) {
      const out = await client.send(new commands.GetCommand({ TableName: tableName, Key: { pk }, ConsistentRead: true }));
      return out.Item;
    },
    /**
     * 여러 항목을 한 트랜잭션으로 쓴다. 조건 실패는 아무것도 쓰지 않고 {applied:false}를 돌려준다.
     * 그 밖의 취소(처리량)와 오류는 그대로 던진다(적용 여부를 성공이나 실패로 단정하지 않는다).
     */
    async transactWrite(transactItems, options) {
      return transact(transactItems, options);
    },
    /**
     * 연결 항목 Put과 신청 Update를 한 트랜잭션으로 쓴다. 둘 다 쓰이거나 둘 다 쓰이지 않는다.
     * 신청이 그 사이 삭제·변경되면 조건이 어긋나 연결 항목도 남지 않는다(고아 항목 방지). 조건 실패면 false다.
     */
    // maxAttempts: 보존 상한이 걸린 쓰기는 1로 둔다(RPL-464 R8-m01). 재시도하면 쓰기 시점 조건이 옛 시각으로 남아 상한을 넘어 커밋될 수 있다.
    //   1이면 충돌은 아무것도 쓰지 않은 채 오류로 돌아오고, 호출자가 다시 검증한다.
    async putAndUpdateIf({ put, pk, update, condition, names, values, maxAttempts }) {
      const r = await transact([
        { Put: { TableName: tableName, Item: put, ConditionExpression: "attribute_not_exists(#pk)", ExpressionAttributeNames: { "#pk": "pk" } } },
        { Update: { TableName: tableName, Key: { pk }, UpdateExpression: update, ConditionExpression: condition, ExpressionAttributeNames: names, ExpressionAttributeValues: values } },
      ], { maxAttempts });
      return r.applied;
    },
    /** pk가 없을 때만 쓴다. 이미 있으면 false. */
    /**
     * 조건을 만족할 때만 항목을 쓴다(일반 Put). 조건이 맞지 않으면 false, 아무것도 쓰지 않는다.
     * 세대 교체(같은 이메일의 옛 신청 기록을 새 신청 기록으로 바꿈)처럼 조건부 덮어쓰기에 쓴다.
     */
    async putIf({ item, condition, names, values }) {
      await requireNoRetry();
      try {
        await client.send(new commands.PutCommand({
          TableName: tableName,
          Item: item,
          ConditionExpression: condition,
          ExpressionAttributeNames: names,
          ExpressionAttributeValues: values,
        }));
        return true;
      } catch (err) {
        if (isConditionFailed(err)) return false;
        throw err;
      }
    },
    async putIfAbsent(item) {
      await requireNoRetry();
      try {
        await client.send(new commands.PutCommand({
          TableName: tableName,
          Item: item,
          ConditionExpression: "attribute_not_exists(#pk)",
          ExpressionAttributeNames: { "#pk": "pk" },
        }));
        return true;
      } catch (err) {
        if (isConditionFailed(err)) return false;
        throw err;
      }
    },
    /** 조건이 맞을 때만 갱신한다. 조건 실패는 false, 그 밖의 오류는 그대로 던진다. */
    async updateIf({ pk, update, condition, names, values }) {
      await requireNoRetry();
      try {
        await client.send(new commands.UpdateCommand({
          TableName: tableName,
          Key: { pk },
          UpdateExpression: update,
          ConditionExpression: condition,
          ExpressionAttributeNames: names,
          ExpressionAttributeValues: values,
        }));
        return true;
      } catch (err) {
        if (isConditionFailed(err)) return false;
        throw err;
      }
    },
  };
}

/**
 * identityPort.getSignupState(applicationId, ownerEmail) → { state, accountId? }.
 * 계약 platform-v2-auth-contract(origin/main f61a948) 481행: accountId는 state가 completed일 때만 돌아온다.
 * 482행: 소유권 검증 입력은 ownerEmail(정규화 이메일)이다. Identity 소유권 비교에만 쓰며 로그·오류 메시지에 넣지 않는다.
 * 반환: { state, accountId }. completed가 아니면 accountId는 null이다. completed인데 계정 ID가 없으면 accountId는 null이고
 *   호출자가 확정 증거 부족으로 처리한다. 상태가 그 밖의 값이거나 계정 ID 형식이 맞지 않거나 조회가 실패하면 던진다(fail-closed).
 */
export async function lookupSignupState(identityPort, applicationId, ownerEmail) {
  if (typeof identityPort?.getSignupState !== "function") {
    throw new Error("identityPort.getSignupState 주입이 없다");
  }
  if (typeof ownerEmail !== "string" || ownerEmail === "") throw new Error("identityPort 조회에 소유 이메일이 필요하다");
  const res = await identityPort.getSignupState(applicationId, ownerEmail);
  const state = res?.state;
  if (!SIGNUP_IDENTITY_STATES.has(state)) throw new Error("identityPort 가입 상태 응답이 맞지 않다");
  if (state !== "completed") return { state, accountId: null };
  if (res.accountId === undefined || res.accountId === null) return { state, accountId: null };
  if (typeof res.accountId !== "string" || !ACCOUNT_ID_FORMAT.test(res.accountId)) {
    throw new Error("identityPort 완료 응답의 계정 ID 형식이 맞지 않다");
  }
  return { state, accountId: res.accountId };
}

/**
 * signup_pending → signed_up 조건부 전이. 현재 가입 티켓 해시가 그대로일 때만 쓴다.
 * 계정 ID는 Identity가 돌려준 값만 넘어온다.
 *   requireLiveTicket: true면 쓰는 순간의 서버 시각을 다시 읽어 "ticketExpiresAt > 판정 시각 + δ"를 조건에 넣는다(정상 완료 경로).
 *   requireLiveTicket: false는 Identity에서 계정 생성이 확정된 부분 실패 복구 경로에서만 쓴다. 호출자가 확정 증거(state "completed")를 먼저 확인해야 한다.
 * 반환: changed는 이번 호출이 전이했는지, signedUp은 결과적으로 signed_up인지다.
 */
export async function markSignedUp(table, app, accountId, now, { requireLiveTicket = true, applicationId } = {}) {
  // 세대 결합은 필수다(D475 R6 M02). 세대 없이 쓰는 호출 경로를 남기지 않는다.
  if (typeof applicationId !== "string" || applicationId === "") throw new Error("markSignedUp: applicationId가 필요하다");
  const at = now();
  const names = {
    "#signupState": "signupState",
    "#signupTicketHash": "signupTicketHash",
    "#accountId": "accountId",
    "#signedUpAt": "signedUpAt",
    "#updatedAt": "updatedAt",
    "#ttl": TTL_ATTRIBUTE,
  };
  const values = {
    ":pending": SIGNUP_STATE.PENDING, ":h": app.signupTicketHash, ":to": SIGNUP_STATE.SIGNED_UP, ":acc": accountId, ":ts": at,
    ":ttl": at + RETENTION_SECONDS,
  };
  let condition = "#signupState = :pending AND #signupTicketHash = :h AND attribute_not_exists(#accountId)";
  if (applicationId !== undefined) {
    // 세대 결합(D475 B): 읽은 신청 세대(applicationId)가 그대로일 때만 쓴다.
    names["#applicationId"] = "applicationId";
    values[":aid"] = applicationId;
    condition += " AND #applicationId = :aid";
  }
  if (requireLiveTicket) {
    names["#signupTicketExpiresAt"] = "signupTicketExpiresAt";
    values[":limit"] = expiryLimit(at);
    condition += " AND #signupTicketExpiresAt > :limit";
  }
  const changed = await table.updateIf({
    pk: app.pk,
    condition,
    update: "SET #signupState = :to, #accountId = :acc, #signedUpAt = :ts, #updatedAt = :ts, #ttl = :ttl",
    names,
    values,
  });
  if (changed) return { changed: true, signedUp: true };
  const after = await table.get(app.pk);
  // 다른 세대가 이미 가입 완료됐더라도 이 세대의 성공으로 세지 않는다.
  const sameGeneration = applicationId === undefined || after?.applicationId === applicationId;
  return { changed: false, signedUp: after?.signupState === SIGNUP_STATE.SIGNED_UP && sameGeneration };
}
