// 베타 초대 발송 기록과 멱등 발송 (RPL-464). 순수 모듈이며 실제 SES를 호출하지 않는다.
//
// 규칙:
//   - 승인 1건당 초대 발송은 1회다. 발송 기록(BetaInviteSend#…)을 조건부 쓰기(attribute_not_exists)로 먼저 잡은 호출만 발송한다.
//   - 상태: pending_send → sent | send_unknown | send_failed.
//   - send_unknown과 send_failed는 자동으로 다시 보내지 않는다. 이미 기록이 있으면 발송 없이 현재 상태를 돌려준다.
//   - pending_send에 멈춘 기록(프로세스가 중간에 죽음)도 자동 재발송하지 않는다. 사람이 확인한다.
//   - sender가 "발송되지 않았음"을 확실히 알 때만 SendRejectedError를 던진다(send_failed).
//     그 밖의 오류(타임아웃·응답 유실 등)는 발송됐을 수도 있으므로 send_unknown이다.
//
// 순서: 기록 선점 → 토큰 발급 → 발송 → 상태 기록. 토큰을 먼저 발급하면 선점에 진 호출이 쓰이지 않는 토큰을 현재 세대로 만들어 버린다.
//
// 보안: 토큰 원문은 sender.sendInvite 인자로만 전달한다. 기록·반환값·오류 이름에는 넣지 않는다.
// sender 구현(SES 등)은 뒤 단계 PR에서 주입한다. 이 모듈은 로그를 남기지 않는다.
//
// 범위 밖: 이메일 일치만으로 기존 계정과 자동 결합하지 않는다. 이 모듈은 계정을 건드리지 않는다.
import {
  APPLICATION_STATUS, RETENTION_SECONDS, TTL_ATTRIBUTE, applicationPk, createTable, isRetentionExpired, nowSeconds, normalizeEmail, retentionCondition,
  sendRecordPk, sha256Hex, tokenLookupPk,
} from "./common.mjs";
import { INVITE_TTL_SECONDS, hashInviteToken, issueInviteToken } from "./invite-token.mjs";

export const SEND_STATUS = Object.freeze({
  PENDING: "pending_send",
  SENT: "sent",
  UNKNOWN: "send_unknown",
  FAILED: "send_failed",
});

// 옛 신청의 작업이 현재 신청과 맞지 않을 때 돌려준다(R7 MAJOR-01). 발송·기록 쓰기는 하지 않는다.
export const STALE_APPLICATION = "stale_application";
// 승인 신청의 90일 보관 상한(RPL-464 m01)을 넘었다. 발송 기록도 토큰도 쓰지 않는다.
export const RETENTION_EXPIRED = "retention_expired";

/** sender가 발송되지 않았음을 확실히 알 때 던진다. 이 경우에만 send_failed로 기록한다. */
export class SendRejectedError extends Error {
  constructor(message = "발송이 거부됐다") {
    super(message);
    this.name = "SendRejectedError";
  }
}

// 오류 이름은 짧은 영문 식별자만 기록한다(메시지·원문은 저장하지 않는다).
const safeErrorName = (err) => (typeof err?.name === "string" && /^[A-Za-z]{1,64}$/.test(err.name) ? err.name : "UnknownError");
const safeMessageId = (receipt) => (typeof receipt?.messageId === "string" && receipt.messageId.length > 0 && receipt.messageId.length <= 200
  ? receipt.messageId
  : undefined);

export function createInviteSender({ client, commands, tableName, inviteStore, sender, now = nowSeconds, ttlSeconds = INVITE_TTL_SECONDS, randomBytes }) {
  const tokenOptions = randomBytes ? { randomBytes } : {};
  if (typeof sender?.sendInvite !== "function") throw new Error("sender.sendInvite 주입이 없다");
  if (typeof inviteStore?.issueInvite !== "function") throw new Error("inviteStore.issueInvite 주입이 없다");
  const table = createTable({ client, commands, tableName });

  // pending_send에서만 다음 상태로 옮긴다. 조건이 안 맞으면 던진다(기록 불일치는 사람이 본다).
  async function transition(recordPk, applicationId, to, detail = {}) {
    const names = { "#status": "status", "#updatedAt": "updatedAt", "#applicationId": "applicationId" };
    const values = { ":from": SEND_STATUS.PENDING, ":to": to, ":ts": now(), ":aid": applicationId };
    const sets = ["#status = :to", "#updatedAt = :ts"];
    if (detail.reason !== undefined) {
      names["#reason"] = "reason";
      values[":reason"] = detail.reason;
      sets.push("#reason = :reason");
    }
    if (detail.messageId !== undefined) {
      names["#messageId"] = "messageId";
      values[":mid"] = detail.messageId;
      sets.push("#messageId = :mid");
    }
    const ok = await table.updateIf({
      pk: recordPk,
      // 신청 ID 일치일 때만 상태를 바꾼다. 다른 신청의 기록은 건드리지 않는다.
      condition: "#status = :from AND #applicationId = :aid",
      update: `SET ${sets.join(", ")}`,
      names,
      values,
    });
    if (!ok) throw new Error("발송 기록 상태 전이 실패: 예상한 상태가 아니다");
  }

  /**
   * 승인된 신청 1건의 초대를 한 번만 보낸다.
   * applicationId를 넘기면 그 신청일 때만 보낸다(옛 작업은 이 값을 들고 다시 실행된다). 넘기지 않으면 지금 신청을 읽어 그 ID로 고정한다.
   * 반환 status: not_found | not_approved | stale_application | already_handled(기록 있음, 발송 안 함)
   *   | send_failed | send_unknown | sent.
   */
  async function sendApprovalInvite({ email, applicationId: pinnedId } = {}) {
    const key = normalizeEmail(email);
    const appPk = applicationPk(key);
    const app = await table.get(appPk);
    if (!app) return { status: "not_found" };
    if (pinnedId !== undefined && app.applicationId !== pinnedId) return { status: STALE_APPLICATION };
    if (app.status !== APPLICATION_STATUS.APPROVED) return { status: "not_approved" };

    const appId = app.applicationId;
    const recordPk = sendRecordPk(appId);
    const ts = now();
    if (isRetentionExpired(app, ts)) return { status: RETENTION_EXPIRED };
    const item = {
      pk: recordPk,
      applicationPk: appPk,
      applicationId: appId,
      status: SEND_STATUS.PENDING,
      createdAt: ts,
      updatedAt: ts,
      // 발송 기록은 이메일 원문을 담지 않는다. 신청 결정 뒤 90일 상한을 같이 건다.
      [TTL_ATTRIBUTE]: (app.decidedAt ?? ts) + RETENTION_SECONDS,
    };
    // 선점은 한 트랜잭션이다(R7 MAJOR-01): 이 신청 ID의 기록이 아직 없고, 현재 신청이 같은 ID의 승인 상태일 때만 기록을 만든다.
    // 신청 확인은 ConditionCheck가 아니라 같은 키의 조건부 Update다. 운영자 역할은 ConditionCheckItem이 거부되므로(#88 IAM) ConditionCheck를 쓰지 않는다.
    // Update는 발송 선점 시각 하나만 SET한다. 상태나 계약 필드는 바꾸지 않는다.
    // 세대 번호는 쓰지 않는다. 옛 작업은 신청이 바뀌었거나 삭제됐으면 여기서 막힌다(기록을 만들지 않는다).
    // 보관 상한도 쓰기 조건에 든다(RPL-464 m01). 쓰기 시각은 쓰기 직전에 읽는다.
    const retention = retentionCondition(now());
    const claim = await table.transactWrite([
      { Put: { TableName: tableName, Item: item, ConditionExpression: "attribute_not_exists(#pk)", ExpressionAttributeNames: { "#pk": "pk" } } },
      {
        Update: {
          TableName: tableName,
          Key: { pk: appPk },
          UpdateExpression: "SET #sendClaimedAt = :ts",
          ConditionExpression: `#applicationId = :aid AND #status = :approved AND ${retention.condition}`,
          ExpressionAttributeNames: { "#applicationId": "applicationId", "#status": "status", "#sendClaimedAt": "sendClaimedAt", ...retention.names },
          ExpressionAttributeValues: { ":aid": appId, ":approved": APPLICATION_STATUS.APPROVED, ":ts": ts, ...retention.values },
        },
      },
    ], { maxAttempts: 1 }); // 보존 상한 조건이 걸림: 충돌 재시도 금지(R8-m01)
    if (!claim.applied) {
      const current = await table.get(appPk);
      if (!current || current.applicationId !== appId || current.status !== APPLICATION_STATUS.APPROVED) {
        return { status: STALE_APPLICATION };
      }
      if (isRetentionExpired(current, now())) return { status: RETENTION_EXPIRED };
      // 신청은 그대로인데 선점이 막혔다: 이 신청의 기록이 이미 있다. 상태가 무엇이든 다시 보내지 않는다.
      const existing = await table.get(recordPk);
      if (!existing) throw new Error("발송 선점 상태를 확인할 수 없다");
      return { status: "already_handled", sendState: existing.status };
    }

    let issue;
    try {
      // 발급은 이 신청 ID에만 한다. 신청이 바뀌었으면 발급이 거부된다.
      issue = await inviteStore.issueInvite({ email: key, applicationId: appId });
    } catch (err) {
      await transition(recordPk, appId, SEND_STATUS.FAILED, { reason: safeErrorName(err) });
      return { status: SEND_STATUS.FAILED, reason: "issue_error" };
    }
    if (!issue.ok) {
      await transition(recordPk, appId, SEND_STATUS.FAILED, { reason: issue.reason });
      return { status: SEND_STATUS.FAILED, reason: issue.reason };
    }

    // 발송 직전 재확인(설계 ses-minimal-design.md 2.5 S-3): 발급 뒤 신청이 삭제·교체·만료됐으면 메일을 보내지 않는다.
    // 그러지 않으면 "죽은 링크" 메일이 나간다. 확인은 강한 일관성 읽기다. 읽기 뒤 발송 사이의 경쟁 창은 남으며, 링크는 수락 때 다시 판정된다.
    const fresh = await table.get(appPk);
    if (!fresh || fresh.applicationId !== appId || fresh.status !== APPLICATION_STATUS.APPROVED || fresh.currentTokenHash !== hashInviteToken(issue.token)) {
      // 이 신청이 삭제됐거나(없음 또는 다른 신청 ID로 교체) 되었으면 삭제 트랜잭션이 이 신청의 발송 기록도 함께 지웠다.
      // 기록이 남아 있는 경우(이 신청 ID가 그대로인데 토큰·상태만 어긋난 경우)에만 실패로 기록한다.
      if (fresh && fresh.applicationId === appId) await transition(recordPk, appId, SEND_STATUS.FAILED, { reason: "deleted" });
      return { status: SEND_STATUS.FAILED, reason: "deleted" };
    }

    let receipt;
    try {
      receipt = await sender.sendInvite({
        to: key,
        token: issue.token,
        expiresAt: issue.expiresAt,
        // 발송 멱등 키는 신청 ID의 해시다(R7 MAJOR-01). 신청마다 키가 달라 옛 신청 발송이 새 신청 키와 겹치지 않는다.
        idempotencyKey: sha256Hex(`invite-send#${appId}`),
      });
    } catch (err) {
      if (err instanceof SendRejectedError) {
        await transition(recordPk, appId, SEND_STATUS.FAILED, { reason: safeErrorName(err) });
        return { status: SEND_STATUS.FAILED };
      }
      await transition(recordPk, appId, SEND_STATUS.UNKNOWN, { reason: safeErrorName(err) });
      return { status: SEND_STATUS.UNKNOWN };
    }

    try {
      await transition(recordPk, appId, SEND_STATUS.SENT, { messageId: safeMessageId(receipt) });
    } catch {
      // 메일은 나갔지만 기록을 못 남긴 경우다. 상태는 pending_send로 남고 자동 재발송은 하지 않는다.
      return { status: SEND_STATUS.SENT, recorded: false };
    }
    return { status: SEND_STATUS.SENT, recorded: true };
  }

  /**
   * 운영자 재발송(V0.1, Owner 승인 2026-12-16). 발송 기록이 send_failed(확실히 미발송)일 때만 한다.
   * 같은 발송 기록(신청 ID 기준)을 send_failed → pending_send로 조건부 전환해 다시 선점하고, 새 토큰을 같은 트랜잭션에서 발급한다.
   * send_unknown·sent·pending_send는 거부한다(자동 재발송 금지). ConditionCheck를 쓰지 않는다(IAM).
   * 반환 status: not_found | stale_application | not_approved | resend_rejected(reason, sendState) | send_failed | send_unknown | sent.
   */
  async function resendFailedInvite({ email, applicationId: pinnedId } = {}) {
    const key = normalizeEmail(email);
    const appPk = applicationPk(key);
    const app = await table.get(appPk);
    if (!app) return { status: "not_found" };
    if (pinnedId !== undefined && app.applicationId !== pinnedId) return { status: STALE_APPLICATION };
    if (app.status !== APPLICATION_STATUS.APPROVED) return { status: "not_approved" };
    const appId = app.applicationId;
    const recordPk = sendRecordPk(appId);
    const at = now();
    // 승인 신청의 보관 상한은 결정 시각(decidedAt) + 90일(RETENTION_SECONDS)이다. 대기 신청 30일 만료(pendingExpiresAt)는
    // 승인 전 대기 상한이라 여기에 쓰지 않는다. 승인 뒤에도 pendingExpiresAt은 남으므로 이를 쓰면 정상 재발송이 막힌다.
    // 상한이 지났거나 결정 시각이 없으면 재발송하지 않는다(보수적 거부). 기록은 바꾸지 않는다.
    // 새 토큰 유효기간(ttlSeconds, 72시간)은 별개이며 이 검사와 무관하다.
    if (isRetentionExpired(app, at)) return { status: "resend_rejected", reason: "expired" };
    if (app.consumedAt !== undefined) return { status: "resend_rejected", reason: "consumed" };
    const record = await table.get(recordPk);
    if (!record) return { status: "resend_rejected", reason: "no_send_record" };
    if (record.status !== SEND_STATUS.FAILED) return { status: "resend_rejected", reason: "not_failed", sendState: record.status };

    const { token, tokenHash } = issueInviteToken(tokenOptions);
    const expiresAt = at + ttlSeconds;
    const nextGen = (app.inviteGen ?? 0) + 1;
    // 보관 상한은 쓰기 조건에도 든다(RPL-464 m01). 사전 검사(at) 뒤 쓰기 직전 시각으로 다시 판정한다.
    const retention = retentionCondition(now());
    const swapCondition = app.currentTokenHash === undefined
      ? "#status = :approved AND #applicationId = :aid AND attribute_not_exists(#consumedAt) AND attribute_not_exists(#currentTokenHash)"
      : "#status = :approved AND #applicationId = :aid AND attribute_not_exists(#consumedAt) AND #currentTokenHash = :old";
    const claim = await table.transactWrite([
      // 새 토큰 조회 항목. 이미 있으면(충돌) 트랜잭션 전체가 취소된다.
      { Put: { TableName: tableName, Item: { pk: tokenLookupPk(tokenHash), applicationPk: appPk, createdAt: at, ttl: expiresAt }, ConditionExpression: "attribute_not_exists(#pk)", ExpressionAttributeNames: { "#pk": "pk" } } },
      // 신청 토큰 교체. 읽은 세대(현재 토큰 해시 등)와 같을 때만 바꾼다. 옛 토큰은 이 순간부터 replaced로 거부된다.
      {
        Update: {
          TableName: tableName,
          Key: { pk: appPk },
          UpdateExpression: "SET #currentTokenHash = :h, #tokenExpiresAt = :exp, #inviteGen = :gen, #issuedAt = :ts, #updatedAt = :ts",
          ConditionExpression: `${swapCondition} AND ${retention.condition}`,
          ExpressionAttributeNames: {
            "#status": "status", "#applicationId": "applicationId", "#consumedAt": "consumedAt", "#currentTokenHash": "currentTokenHash",
            "#tokenExpiresAt": "tokenExpiresAt", "#inviteGen": "inviteGen", "#issuedAt": "issuedAt", "#updatedAt": "updatedAt",
            ...retention.names,
          },
          ExpressionAttributeValues: {
            ":approved": APPLICATION_STATUS.APPROVED, ":aid": appId, ":h": tokenHash, ":exp": expiresAt, ":gen": nextGen, ":ts": at,
            ...(app.currentTokenHash === undefined ? {} : { ":old": app.currentTokenHash }),
            ...retention.values,
          },
        },
      },
      // 발송 기록 선점: send_failed일 때만 pending_send로. 실패 사유는 지운다. 다른 신청의 기록이면 조건이 어긋난다.
      {
        Update: {
          TableName: tableName,
          Key: { pk: recordPk },
          UpdateExpression: "SET #status = :pending, #updatedAt = :ts, #resendAt = :ts REMOVE #reason",
          ConditionExpression: "#status = :failed AND #applicationId = :aid",
          ExpressionAttributeNames: { "#status": "status", "#updatedAt": "updatedAt", "#resendAt": "resendAt", "#reason": "reason", "#applicationId": "applicationId" },
          ExpressionAttributeValues: { ":pending": SEND_STATUS.PENDING, ":failed": SEND_STATUS.FAILED, ":aid": appId, ":ts": at },
        },
      },
    ], { maxAttempts: 1 }); // 보존 상한 조건이 걸림: 충돌 재시도 금지(R8-m01)
    if (!claim.applied) {
      // 어느 조건이 어긋났는지 다시 읽어 구분한다. 발송은 하지 않는다.
      const current = await table.get(appPk);
      if (!current || current.applicationId !== appId) return { status: STALE_APPLICATION };
      // 상한 초과는 소비 여부보다 먼저 보고한다(상한 거부가 소비 상태를 드러내지 않게 한다).
      if (isRetentionExpired(current, now())) return { status: "resend_rejected", reason: "expired" };
      if (current.consumedAt !== undefined) return { status: "resend_rejected", reason: "consumed" };
      const now2 = await table.get(recordPk);
      if (!now2) return { status: "resend_rejected", reason: "no_send_record" };
      return { status: "resend_rejected", reason: "not_failed", sendState: now2.status };
    }

    // 발송 직전 재확인(기존 S-3과 같은 규칙). 재발송 선점 뒤 신청이 삭제·교체됐으면 보내지 않는다.
    const fresh = await table.get(appPk);
    if (!fresh || fresh.applicationId !== appId || fresh.status !== APPLICATION_STATUS.APPROVED || fresh.currentTokenHash !== tokenHash) {
      if (fresh && fresh.applicationId === appId) await transition(recordPk, appId, SEND_STATUS.FAILED, { reason: "deleted" });
      return { status: SEND_STATUS.FAILED, reason: "deleted" };
    }

    let receipt;
    try {
      receipt = await sender.sendInvite({
        to: key,
        token,
        expiresAt,
        // 재발송은 최초 시도와 다른 멱등 키를 쓴다(세대 번호 포함). 최초 시도는 미발송이 확실했다.
        idempotencyKey: sha256Hex(`invite-send#${appId}#resend${nextGen}`),
      });
    } catch (err) {
      if (err instanceof SendRejectedError) {
        await transition(recordPk, appId, SEND_STATUS.FAILED, { reason: safeErrorName(err) });
        return { status: SEND_STATUS.FAILED };
      }
      await transition(recordPk, appId, SEND_STATUS.UNKNOWN, { reason: safeErrorName(err) });
      return { status: SEND_STATUS.UNKNOWN };
    }
    try {
      await transition(recordPk, appId, SEND_STATUS.SENT, { messageId: safeMessageId(receipt) });
    } catch {
      return { status: SEND_STATUS.SENT, recorded: false };
    }
    return { status: SEND_STATUS.SENT, recorded: true };
  }

  /** 발송 기록 조회(강한 일관성, 신청 ID 기준). 운영 확인용이며 상태를 바꾸지 않는다. */
  async function getSendRecord({ applicationId }) {
    if (typeof applicationId !== "string" || applicationId === "") return undefined;
    const rec = await table.get(sendRecordPk(applicationId));
    if (!rec) return undefined;
    return { status: rec.status, reason: rec.reason, createdAt: rec.createdAt, updatedAt: rec.updatedAt };
  }

  return { sendApprovalInvite, resendFailedInvite, getSendRecord };
}
