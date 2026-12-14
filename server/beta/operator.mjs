// Owner 전용 작업 (RPL-464, Owner 결정 2026-12-14): 초대 재발급, 가입 티켓 복구.
//
// 경계:
//   - 공개 경로 모듈(application-store, invite-store, signup-store, public-response)은 이 파일을 import하지 않는다.
//     tests/beta-boundary.test.mjs가 소스를 읽어 이것을 고정한다.
//   - 작업마다 Owner 컨텍스트(createOwnerContext로 만든 객체)를 필수 인자로 받는다.
//     컨텍스트는 WeakSet에 등록된 객체만 통과한다. 플래그만 붙인 일반 객체는 거부된다.
//
// 한계(중요): WeakSet 검사는 "일반 객체 위조"를 막을 뿐이다. 이 파일을 import할 수 있는 코드라면 누구나 createOwnerContext를 호출할 수 있다.
//   경계의 실체는 (1) 공개 경로가 이 파일을 import하지 않는 것과 (2) 호출 지점 리뷰다. 운영 권한 분리(IAM)는 인프라 PR의 몫이다.
//
// 재발급: 이전 토큰은 currentTokenHash 교체로 즉시 무효다. 이미 소비된 신청은 재발급하지 않는다.
// 가입 티켓 복구: 계정이 없고 티켓이 만료된 신청에만 새 티켓 1개를 낸다. 초대 토큰은 소비된 상태 그대로다. 반복 호출은 멱등이다.
import crypto from "node:crypto";
import {
  APPLICATION_STATUS, BetaInputError, SIGNUP_STATE, SIGNUP_TICKET_TTL_SECONDS, applicationPk, createTable,
  lookupAccount, markSignedUp, nowSeconds, normalizeEmail, signupTicketPk, tokenLookupPk,
} from "./common.mjs";
import { INVITE_TTL_SECONDS, issueInviteToken } from "./invite-token.mjs";

const ownerContexts = new WeakSet();

/** Owner 작업 컨텍스트를 만든다. 승인 근거(approvalRef, 예: Owner 결정 기록 참조)를 필수로 받는다. */
export function createOwnerContext({ approvalRef } = {}) {
  if (typeof approvalRef !== "string" || approvalRef.trim().length === 0 || approvalRef.length > 200) {
    throw new BetaInputError("Owner 승인 근거(approvalRef)가 필요하다");
  }
  const ctx = Object.freeze({ kind: "owner", approvalRef: approvalRef.trim() });
  ownerContexts.add(ctx);
  return ctx;
}

/** 이 모듈이 만든 컨텍스트인지 본다. 원시값·일반 객체·복사본은 false다. */
export function isOwnerContext(ctx) {
  return ownerContexts.has(ctx);
}

function assertOwner(ctx) {
  if (!isOwnerContext(ctx)) throw new BetaInputError("Owner 작업 컨텍스트가 아니다");
}

export function createOperator({
  client, commands, tableName, identityPort, now = nowSeconds, randomBytes = crypto.randomBytes,
  inviteTtlSeconds = INVITE_TTL_SECONDS, signupTtlSeconds = SIGNUP_TICKET_TTL_SECONDS,
}) {
  const table = createTable({ client, commands, tableName });
  const tokenOptions = { randomBytes };

  /** 재발급. 이전 토큰을 즉시 무효화한다. 소비된 신청은 거부한다. */
  async function reissueInvite(ctx, { email }) {
    assertOwner(ctx);
    const pk = applicationPk(normalizeEmail(email));
    const app = await table.get(pk);
    if (!app) return { ok: false, reason: "not_found" };
    if (app.status !== APPLICATION_STATUS.APPROVED) return { ok: false, reason: "not_approved" };
    if (app.consumedAt !== undefined) return { ok: false, reason: "already_consumed" };
    if (app.currentTokenHash === undefined) return { ok: false, reason: "not_issued" };

    const { token, tokenHash } = issueInviteToken(tokenOptions);
    const ts = now();
    const expiresAt = ts + inviteTtlSeconds;
    const nextGen = (app.inviteGen ?? 0) + 1;
    const linked = await table.putIfAbsent({ pk: tokenLookupPk(tokenHash), applicationPk: pk, createdAt: ts });
    if (!linked) throw new Error("초대 조회 항목 충돌");

    const swapped = await table.updateIf({
      pk,
      condition: "#status = :approved AND #currentTokenHash = :old AND #inviteGen = :oldGen AND attribute_not_exists(#consumedAt)",
      update: "SET #currentTokenHash = :h, #tokenExpiresAt = :exp, #inviteGen = :gen, #issuedAt = :ts, #updatedAt = :ts",
      names: {
        "#status": "status",
        "#currentTokenHash": "currentTokenHash",
        "#tokenExpiresAt": "tokenExpiresAt",
        "#inviteGen": "inviteGen",
        "#issuedAt": "issuedAt",
        "#consumedAt": "consumedAt",
        "#updatedAt": "updatedAt",
      },
      values: {
        ":approved": APPLICATION_STATUS.APPROVED,
        ":old": app.currentTokenHash,
        ":oldGen": app.inviteGen ?? 0,
        ":h": tokenHash,
        ":exp": expiresAt,
        ":gen": nextGen,
        ":ts": ts,
      },
    });
    if (swapped) return { ok: true, token, expiresAt, inviteGen: nextGen };
    const after = await table.get(pk);
    if (after?.consumedAt !== undefined) return { ok: false, reason: "already_consumed" };
    return { ok: false, reason: "changed" };
  }

  /**
   * 가입 티켓 복구. 계정이 있으면 signed_up으로 정리하고 login을 돌려준다.
   * 계정이 없고 현재 티켓이 아직 유효하면 새로 내지 않는다(issued: false, 멱등).
   * 계정이 없고 티켓이 만료됐을 때만 새 티켓 1개를 낸다. 동시에 두 번 와도 조건부 갱신 한 번만 낸다.
   */
  async function recoverSignupTicket(ctx, { email }) {
    assertOwner(ctx);
    const pk = applicationPk(normalizeEmail(email));
    const app = await table.get(pk);
    if (!app) return { ok: false, reason: "not_found" };
    if (app.status !== APPLICATION_STATUS.APPROVED) return { ok: false, reason: "not_approved" };
    if (app.consumedAt === undefined) return { ok: false, reason: "not_consumed" };
    if (app.signupState === SIGNUP_STATE.SIGNED_UP) return { ok: true, action: "login", issued: false };
    if (app.signupState !== SIGNUP_STATE.PENDING) return { ok: false, reason: "not_pending" };

    let accountId;
    try {
      accountId = await lookupAccount(identityPort, app.applicationId);
    } catch {
      return { ok: false, reason: "identity_unavailable" };
    }
    if (accountId) {
      const marked = await markSignedUp(table, app, accountId, now);
      return marked.signedUp
        ? { ok: true, action: "login", issued: false }
        : { ok: false, reason: "state_changed" };
    }
    if (now() < app.signupTicketExpiresAt) {
      return { ok: true, action: "resume_signup", issued: false, expiresAt: app.signupTicketExpiresAt };
    }

    const ticket = issueInviteToken(tokenOptions);
    const ts = now();
    const expiresAt = ts + signupTtlSeconds;
    const linked = await table.putIfAbsent({ pk: signupTicketPk(ticket.tokenHash), applicationPk: pk, createdAt: ts });
    if (!linked) throw new Error("가입 티켓 조회 항목 충돌");
    const swapped = await table.updateIf({
      pk,
      condition: "#signupState = :pending AND #signupTicketHash = :old AND attribute_not_exists(#accountId)",
      update: "SET #signupTicketHash = :h, #signupTicketExpiresAt = :exp, #signupTicketIssuedAt = :ts, #updatedAt = :ts",
      names: {
        "#signupState": "signupState",
        "#signupTicketHash": "signupTicketHash",
        "#signupTicketExpiresAt": "signupTicketExpiresAt",
        "#signupTicketIssuedAt": "signupTicketIssuedAt",
        "#accountId": "accountId",
        "#updatedAt": "updatedAt",
      },
      values: { ":pending": SIGNUP_STATE.PENDING, ":old": app.signupTicketHash, ":h": ticket.tokenHash, ":exp": expiresAt, ":ts": ts },
    });
    if (swapped) return { ok: true, action: "resume_signup", issued: true, ticket: ticket.token, expiresAt };
    // 진 쪽: 다른 복구나 완료가 먼저 끝났다. 현재 상태를 그대로 알려준다.
    const after = await table.get(pk);
    if (after?.signupState === SIGNUP_STATE.SIGNED_UP) return { ok: true, action: "login", issued: false };
    return { ok: true, action: "resume_signup", issued: false, reason: "already_recovered" };
  }

  return { reissueInvite, recoverSignupTicket };
}
