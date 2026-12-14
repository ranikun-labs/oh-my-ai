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
  isLive, lookupAccount, lookupSignupState, markSignedUp, nowSeconds, normalizeEmail, signupTicketPk, tokenLookupPk, verifyNoRetryClient,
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
  // 롤백 쓰기 결과: 적용 여부를 아는 경우만 명시한다. 예외는 "unknown"(다시 확인하기 전까지 미확정)이다.
  async function rollbackTicket(pk, prev, newHash) {
    try {
      const reverted = await revertTicket(pk, prev, newHash);
      return reverted ? null : { ok: false, reason: "rollback_failed", applied: "not_applied" };
    } catch {
      return { ok: false, reason: "rollback_failed", applied: "unknown" };
    }
  }

  /** 재발급. 이전 토큰을 즉시 무효화한다. 소비된 신청은 거부한다. */
  async function reissueInvite(ctx, { email }) {
    assertOwner(ctx);
    if (!(await verifyNoRetryClient(client))) return { ok: false, reason: "client_unverified" };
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
   * 가입 티켓 복구. Identity 확정 상태를 기준으로 판정한다. 결과 action:
   *   - login: Identity가 계정 생성을 확정(completed)했다. 신청을 signed_up으로 정리한다(만료와 무관, 새 계정·권한 없음).
   *   - resume_signup(issued: false): 확정 계정 없음(none)이고 현재 티켓이 아직 유효하다. 새로 내지 않는다(멱등).
   *   - resume_signup(issued: true): 확정 계정 없음(none)이고 티켓이 만료됐다. 새 티켓 1개를 낸다.
   * 거부(fail-closed, 상태 무변경): Identity 조회 실패, in_progress, unknown, 증거 부족.
   *
   * 원자성 한계(알려진 한계, Identity 측 멱등 필요): 이 모듈은 "조회 none → 새 티켓 기록 → 재조회 none"으로 판정한다.
   * 재조회 뒤에 Identity가 계정 생성을 시작하는 시점은 막을 수 없다. 이 경우는 재조회 결과로 되돌리거나(in_progress 등) 완료 경로로 정리한다.
   * 완전한 막음은 Identity 쪽이 applicationId 기준 가입을 멱등으로 처리하고 결합을 유일하게 만들 때만 가능하다(연결 PR 항목).
   */
  async function recoverSignupTicket(ctx, { email }) {
    assertOwner(ctx);
    if (!(await verifyNoRetryClient(client))) return { ok: false, reason: "client_unverified" };
    const pk = applicationPk(normalizeEmail(email));
    const app = await table.get(pk);
    if (!app) return { ok: false, reason: "not_found" };
    if (app.status !== APPLICATION_STATUS.APPROVED) return { ok: false, reason: "not_approved" };
    if (app.consumedAt === undefined) return { ok: false, reason: "not_consumed" };
    if (app.signupState === SIGNUP_STATE.SIGNED_UP) return { ok: true, action: "login", issued: false };
    if (app.signupState !== SIGNUP_STATE.PENDING) return { ok: false, reason: "not_pending" };
    // 재발급 중이거나 Identity 재조회로 확정되지 않은 티켓(signupTicketConfirmed false)은 만료 시각만 보고 성공 처리하지 않는다.
    // 이긴 요청이 재조회 중이거나 롤백 중일 수 있으므로 거부한다(fail-closed). 확정 표시가 없는 기존 티켓은 확정된 것으로 본다.
    if (app.signupTicketConfirmed === false) return { ok: false, reason: "state_unconfirmed" };

    const readState = async () => lookupSignupState(identityPort, app.applicationId);
    const readAccount = async () => lookupAccount(identityPort, app.applicationId);

    let state;
    try {
      state = await readState();
    } catch {
      return { ok: false, reason: "identity_unavailable" };
    }
    if (state === "completed") return completeFromIdentity(app, readAccount, now, table);
    if (state !== "none") return { ok: false, reason: `identity_${state}` };

    if (isLive(now(), app.signupTicketExpiresAt)) {
      return { ok: true, action: "resume_signup", issued: false, expiresAt: app.signupTicketExpiresAt };
    }

    // 만료된 티켓: 새 티켓을 기록한 뒤 Identity 상태를 다시 읽는다. 그 사이 계정이 생겼으면 새 티켓을 되돌린다.
    const ticket = issueInviteToken(tokenOptions);
    const ts = now();
    const expiresAt = ts + signupTtlSeconds;
    const linked = await table.putIfAbsent({ pk: signupTicketPk(ticket.tokenHash), applicationPk: pk, createdAt: ts });
    if (!linked) throw new Error("가입 티켓 조회 항목 충돌");
    const swapped = await table.updateIf({
      pk,
      condition: "#signupState = :pending AND #signupTicketHash = :old AND attribute_not_exists(#accountId)",
      update: "SET #signupTicketHash = :h, #signupTicketExpiresAt = :exp, #signupTicketIssuedAt = :ts, #signupTicketConfirmed = :unconf, #updatedAt = :ts",
      names: {
        "#signupState": "signupState",
        "#signupTicketHash": "signupTicketHash",
        "#signupTicketExpiresAt": "signupTicketExpiresAt",
        "#signupTicketIssuedAt": "signupTicketIssuedAt",
        "#signupTicketConfirmed": "signupTicketConfirmed",
        "#accountId": "accountId",
        "#updatedAt": "updatedAt",
      },
      values: { ":pending": SIGNUP_STATE.PENDING, ":old": app.signupTicketHash, ":h": ticket.tokenHash, ":exp": expiresAt, ":ts": ts, ":unconf": false },
    });
    if (!swapped) {
      // 진 쪽: 이긴 요청이 Identity 재조회나 롤백을 아직 하고 있을 수 있다. 확정된 완료(signed_up)만 성공으로 보고,
      // 그 밖에는 성공이 아니다(resume을 돌려주지 않는다).
      const after = await table.get(pk);
      if (after?.signupState === SIGNUP_STATE.SIGNED_UP) return { ok: true, action: "login", issued: false };
      return { ok: false, reason: "state_unconfirmed" };
    }

    let after;
    try {
      after = await readState();
    } catch {
      const rolledBack = await rollbackTicket(pk, app, ticket.tokenHash);
      if (rolledBack) return rolledBack;
      return { ok: false, reason: "identity_unavailable" };
    }
    if (after === "none") {
      // 재조회가 none으로 확정됐을 때만 새 티켓을 확정 표시하고 돌려준다. 확정에 실패하면 되돌리고 성공하지 않는다.
      if (await confirmTicket(pk, ticket.tokenHash)) return { ok: true, action: "resume_signup", issued: true, ticket: ticket.token, expiresAt };
      const rolledBack = await rollbackTicket(pk, app, ticket.tokenHash);
      return rolledBack ?? { ok: false, reason: "state_unconfirmed" };
    }
    if (after === "completed") return completeFromIdentity(app, readAccount, now, table);
    const rolledBack = await rollbackTicket(pk, app, ticket.tokenHash);
    if (rolledBack) return rolledBack;
    return { ok: false, reason: `identity_${after}` };
  }

  /**
   * 새로 발급한 티켓 세대를 이전 세대 전체(해시·만료 시각·발급 시각)로 되돌린다. 원자적 조건부 갱신 한 번이다.
   * 조건: 현재 해시가 새 해시와 같을 때만(다른 복구·완료가 먼저 바꿨다면 되돌리지 않는다).
   * 이전 해시가 없으면 빈 문자열로 둬서 어떤 티켓도 맞지 않게 하고, 만료 시각은 0(과거)으로 둬서 어떤 경우에도 resume되지 않게 한다.
   * 반환 true는 되돌림이 확인됐다는 뜻이다. false(경쟁에서 짐)면 호출자는 성공·resume을 반환하지 말고 거부한다.
   */
  // 확정 표시(signupTicketConfirmed)는 되돌린 뒤 확정 상태(true)로 둔다. 되돌린 이전 티켓은 이미 확정된 것만 쓸 수 있었다(미확정이면 복구 경로가 거부한다).
  async function confirmTicket(pk, newHash) {
    try {
      return await table.updateIf({
        pk,
        condition: "#signupTicketHash = :h AND #signupTicketConfirmed = :unconf AND #signupState = :pending",
        update: "SET #signupTicketConfirmed = :conf, #updatedAt = :ts",
        names: { "#signupTicketHash": "signupTicketHash", "#signupTicketConfirmed": "signupTicketConfirmed", "#signupState": "signupState", "#updatedAt": "updatedAt" },
        values: { ":h": newHash, ":unconf": false, ":conf": true, ":pending": SIGNUP_STATE.PENDING, ":ts": now() },
      });
    } catch {
      return false;
    }
  }

  async function revertTicket(pk, prev, newHash) {
    return table.updateIf({
      pk,
      condition: "#signupTicketHash = :new AND #signupState = :pending",
      update: "SET #signupTicketHash = :oldHash, #signupTicketExpiresAt = :oldExp, #signupTicketIssuedAt = :oldIss, #signupTicketConfirmed = :conf, #updatedAt = :ts",
      names: {
        "#signupTicketHash": "signupTicketHash",
        "#signupTicketExpiresAt": "signupTicketExpiresAt",
        "#signupTicketIssuedAt": "signupTicketIssuedAt",
        "#signupTicketConfirmed": "signupTicketConfirmed",
        "#signupState": "signupState",
        "#updatedAt": "updatedAt",
      },
      values: {
        ":conf": true,
        ":new": newHash,
        ":oldHash": prev.signupTicketHash ?? "",
        ":oldExp": prev.signupTicketExpiresAt ?? 0,
        ":oldIss": prev.signupTicketIssuedAt ?? 0,
        ":pending": SIGNUP_STATE.PENDING,
        ":ts": now(),
      },
    });
  }

  // Identity가 완료를 확정한 경우의 복구 경로: 계정 ID를 받아 상태만 signed_up으로 정리한다(만료 검사 없음, 새 계정·권한 없음).
  async function completeFromIdentity(app, readAccount, clock, tbl) {
    let accountId;
    try {
      accountId = await readAccount();
    } catch {
      return { ok: false, reason: "identity_unavailable" };
    }
    if (!accountId) return { ok: false, reason: "evidence_missing" };
    // 새 티켓을 기록한 뒤에 호출될 수 있으므로 현재 레코드를 다시 읽어 해시 조건을 맞춘다.
    const current = await tbl.get(app.pk);
    if (!current) return { ok: false, reason: "not_found" };
    const marked = await markSignedUp(tbl, current, accountId, clock, { requireLiveTicket: false });
    return marked.signedUp ? { ok: true, action: "login", issued: false } : { ok: false, reason: "state_changed" };
  }

  return { reissueInvite, recoverSignupTicket };
}
