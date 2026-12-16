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
  APPLICATION_STATUS, RETENTION_SECONDS, TTL_ATTRIBUTE, applicationPk, createTable, emailKey, nowSeconds, normalizeEmail, sendRecordPk,
} from "./common.mjs";

export const SEND_STATUS = Object.freeze({
  PENDING: "pending_send",
  SENT: "sent",
  UNKNOWN: "send_unknown",
  FAILED: "send_failed",
});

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

export function createInviteSender({ client, commands, tableName, inviteStore, sender, now = nowSeconds }) {
  if (typeof sender?.sendInvite !== "function") throw new Error("sender.sendInvite 주입이 없다");
  if (typeof inviteStore?.issueInvite !== "function") throw new Error("inviteStore.issueInvite 주입이 없다");
  const table = createTable({ client, commands, tableName });

  // pending_send에서만 다음 상태로 옮긴다. 조건이 안 맞으면 던진다(기록 불일치는 사람이 본다).
  async function transition(recordPk, generation, to, detail = {}) {
    const names = { "#status": "status", "#updatedAt": "updatedAt", "#applicationId": "applicationId" };
    const values = { ":from": SEND_STATUS.PENDING, ":to": to, ":ts": now(), ":aid": generation };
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
      // 세대 결합(D475 A·m04): 이 기록을 만든 신청 세대일 때만 상태를 바꾼다. 같은 이메일의 새 세대 기록은 건드리지 않는다.
      condition: "#status = :from AND #applicationId = :aid",
      update: `SET ${sets.join(", ")}`,
      names,
      values,
    });
    if (!ok) throw new Error("발송 기록 상태 전이 실패: 예상한 상태가 아니다");
  }

  /**
   * 승인된 신청 1건의 초대를 한 번만 보낸다.
   * 반환 status: not_found | not_approved | already_handled(기록 있음, 발송 안 함) | send_failed | send_unknown | sent.
   */
  async function sendApprovalInvite({ email }) {
    const key = normalizeEmail(email);
    const appPk = applicationPk(key);
    const app = await table.get(appPk);
    if (!app) return { status: "not_found" };
    if (app.status !== APPLICATION_STATUS.APPROVED) return { status: "not_approved" };

    const recordPk = sendRecordPk(key);
    const generation = app.applicationId;
    const ts = now();
    // 발송 기록은 신청 세대(applicationId)를 가진다(D475 m04). 같은 이메일의 옛 세대 기록(삭제 뒤 남은 고아)은 새 세대가 덮어쓴다.
    // 같은 세대 기록이 이미 있으면 덮어쓰지 않는다(already_handled). 조건: 기록 없음 또는 다른 세대의 기록이다.
    // 읽은 기록의 세대에 맞춰 조건부로 쓴다(compare-and-swap). 같은 세대 기록이면 덮어쓰지 않는다. 옛 세대 기록이면 그 값과 같을 때만 덮어쓴다.
    const seen = await table.get(recordPk);
    const item = {
      pk: recordPk,
      applicationPk: appPk,
      applicationId: generation,
      status: SEND_STATUS.PENDING,
      createdAt: ts,
      updatedAt: ts,
      // 발송 기록의 pk는 이메일 해시(식별자)다. 신청 결정 뒤 90일 상한을 같이 건다.
      [TTL_ATTRIBUTE]: (app.decidedAt ?? ts) + RETENTION_SECONDS,
    };
    let claimed = false;
    if (seen === undefined) {
      claimed = await table.putIf({ item, condition: "attribute_not_exists(#pk)", names: { "#pk": "pk" } });
    } else if (seen.applicationId === undefined) {
      claimed = await table.putIf({ item, condition: "attribute_not_exists(#applicationId)", names: { "#applicationId": "applicationId" } });
    } else if (seen.applicationId !== generation) {
      claimed = await table.putIf({
        item,
        condition: "#applicationId = :seen",
        names: { "#applicationId": "applicationId" },
        values: { ":seen": seen.applicationId },
      });
    }
    if (!claimed) {
      // 이미 기록이 있다. 상태가 무엇이든 여기서는 발송하지 않는다.
      const existing = await table.get(recordPk);
      return { status: "already_handled", sendState: existing?.status };
    }

    let issue;
    try {
      // 발급은 이 신청 세대에만 한다(D475 A). 옛 세대 발송이 같은 이메일의 새 신청에 토큰을 만들지 않는다.
      issue = await inviteStore.issueInvite({ email: key, applicationId: generation });
    } catch (err) {
      await transition(recordPk, generation, SEND_STATUS.FAILED, { reason: safeErrorName(err) });
      return { status: SEND_STATUS.FAILED, reason: "issue_error" };
    }
    if (!issue.ok) {
      await transition(recordPk, generation, SEND_STATUS.FAILED, { reason: issue.reason });
      return { status: SEND_STATUS.FAILED, reason: issue.reason };
    }

    let receipt;
    try {
      receipt = await sender.sendInvite({
        to: key,
        token: issue.token,
        expiresAt: issue.expiresAt,
        idempotencyKey: emailKey(key),
      });
    } catch (err) {
      if (err instanceof SendRejectedError) {
        await transition(recordPk, generation, SEND_STATUS.FAILED, { reason: safeErrorName(err) });
        return { status: SEND_STATUS.FAILED };
      }
      await transition(recordPk, generation, SEND_STATUS.UNKNOWN, { reason: safeErrorName(err) });
      return { status: SEND_STATUS.UNKNOWN };
    }

    try {
      await transition(recordPk, generation, SEND_STATUS.SENT, { messageId: safeMessageId(receipt) });
    } catch {
      // 메일은 나갔지만 기록을 못 남긴 경우다. 상태는 pending_send로 남고 자동 재발송은 하지 않는다.
      return { status: SEND_STATUS.SENT, recorded: false };
    }
    return { status: SEND_STATUS.SENT, recorded: true };
  }

  /** 발송 기록 조회(강한 일관성). 운영 확인용이며 상태를 바꾸지 않는다. */
  async function getSendRecord({ email }) {
    const rec = await table.get(sendRecordPk(normalizeEmail(email)));
    if (!rec) return undefined;
    return { status: rec.status, reason: rec.reason, createdAt: rec.createdAt, updatedAt: rec.updatedAt };
  }

  return { sendApprovalInvite, getSendRecord };
}
