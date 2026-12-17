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
// 가입 티켓 복구: Identity가 not_started인 신청에 새 티켓 1개를 낸다(티켓이 살아 있어도, 쿠키를 잃은 사용자 복구용). 직전 티켓은 즉시 무효다. 초대 토큰은 소비된 상태 그대로다.
import crypto from "node:crypto";
import {
  APPLICATION_STATUS, BetaInputError, SIGNUP_STATE, SIGNUP_TICKET_TTL_SECONDS, applicationPk, createTable, generationCondition,
  isLive, isRetentionExpired, retentionCondition, sameGeneration, lookupSignupState, markSignedUp, nowSeconds, normalizeEmail, signupTicketPk, tokenLookupPk, verifyNoRetryClient,
} from "./common.mjs";
import { INVITE_TTL_SECONDS, issueInviteToken } from "./invite-token.mjs";

export { createOwnerContext, isOwnerContext } from "./owner-context.mjs";
import { assertOwner } from "./owner-context.mjs";

// 상태 전이표 (RPL-464, B-D4M01 이후 정합화). 신청 레코드의 가입 티켓 세대 기준.
//   상태: U = 미확정(이 요청이 CAS로 쓴 새 세대, signupTicketConfirmed=false)
//         C = 확정(signupTicketConfirmed=true, 또는 표시가 없는 기존 소비 티켓)
//         R = 롤백됨(이전 세대 전체 복원, 확정 표시는 true)
//   원칙: 적용 여부가 불명이면 재조회로 실제 상태를 확인하기 전까지 성공도 롤백도 하지 않는다.
//         롤백은 "내 해시 AND 미확정 AND 대기"일 때만 조건부로 한다(확정된 세대는 되돌리지 않는다).
//         어떤 경로에서도 미확정 티켓으로 성공을 돌려주지 않는다.
//
//   [진입] SIGNED_UP → login. 미확정 표시 → state_unconfirmed(재조회 없음).
//          C + Identity not_started → 살아 있든 만료됐든 CAS로 새 세대 발급(이전 티켓 즉시 무효, Foundation §3.11.6).
//   [CAS: C/K → U]
//     성공                → U, Identity 재조회로 진행
//     조건 실패 또는 예외 → 재조회: 내 해시면 적용된 것(응답 유실)으로 보고 U로 진행
//                           SIGNED_UP이면 login, 그 밖은 state_unconfirmed(진 쪽, 상태 무변경)
//                           재조회 실패면 state_unconfirmed(applied:unknown, 무변경 가정 없음)
//   [Identity 재조회, U]
//     not_started         → 확정 쓰기
//     completed           → completeFromIdentity(확정 완료 복구, 만료와 무관)
//     none/in_progress/unknown/예외 → 롤백
//   [확정 쓰기: U → C, 조건 = 내 해시 AND 미확정 AND 대기]
//     성공                → C, resume(issued:true, 티켓 1개)
//     조건 실패 또는 예외 → 재조회: 내 해시 AND 확정 → C(응답 유실 복구, 성공)
//                           내 해시 AND 미확정 → 미적용, 롤백
//                           해시가 다름 → 충돌, state_unconfirmed(롤백 안 함)
//                           재조회 실패 → state_unconfirmed(applied:unknown, 롤백 안 함)
//   [롤백: U → R, 조건 = 내 해시 AND 미확정 AND 대기]
//     성공                → R, 원래 실패 사유 반환(identity_<state> 또는 identity_unavailable)
//     조건 실패           → 다른 쓰기가 이미 바꿈, 되돌리지 않음, rollback_failed(applied:not_applied)
//     예외                → 적용 여부 미확정, rollback_failed(applied:unknown). 성공 반환 금지.
//   [재발급(초대 토큰) CAS: 현재 해시 교체]
//     성공                → 새 토큰 반환
//     조건 실패 또는 예외 → 재조회: 내 해시면 적용된 것으로 보고 토큰 반환, 소비됐으면 already_consumed,
//                           그 밖은 changed, 재조회 실패면 state_unconfirmed(applied:unknown, 토큰 미반환)
//
// 원자성 한계: Identity가 신청 ID 기준 가입을 멱등으로 처리하고 결합을 유일하게 만들 때만 "재조회 none" 뒤 계정 생성 경합을 완전히 막는다(B-M03, 연결 PR 항목).
// 확정 표시가 U에 머무르면(프로세스가 확정 전에 죽은 경우) Owner 복구는 계속 state_unconfirmed로 거부한다. 정리는 수동 절차다(알려진 한계).

export function createOperator({
  client, commands, tableName, identityPort, now = nowSeconds, randomBytes = crypto.randomBytes,
  inviteTtlSeconds = INVITE_TTL_SECONDS, signupTtlSeconds = SIGNUP_TICKET_TTL_SECONDS,
}) {
  const table = createTable({ client, commands, tableName });
  const tokenOptions = { randomBytes };

  // 응답 유실 대비: 쓰기 결과가 불명이면 레코드를 다시 읽어 실제 상태로 판정한다.
  async function readRecord(pk) {
    try {
      return { ok: true, item: await table.get(pk) };
    } catch {
      return { ok: false };
    }
  }

  // 쓰기 한 번. true(적용) | false(조건 실패) | "error"(예외: 적용 여부 불명).
  async function tryWrite(run) {
    try {
      return (await run()) ? true : false;
    } catch {
      return "error";
    }
  }

  // 롤백 쓰기 결과: 적용 여부를 아는 경우만 명시한다. 예외는 "unknown"이다. 성공이면 null.
  async function rollbackTicket(pk, prev, newHash) {
    try {
      const reverted = await revertTicket(pk, prev, newHash);
      return reverted ? null : { ok: false, reason: "rollback_failed", applied: "not_applied" };
    } catch {
      return { ok: false, reason: "rollback_failed", applied: "unknown" };
    }
  }

  // 롤백 조건: 내 해시 AND 미확정 AND 대기 AND 읽은 세대(applicationId). 확정된 세대(또는 다른 요청이 쓴 세대)는 되돌리지 않는다.
  // 세대 조건이 없으면, 롤백 전에 신청이 삭제되고 새 세대가 승인돼도 옛 세대의 롤백이 새 세대 레코드를 건드릴 수 있다.
  async function revertTicket(pk, prev, newHash) {
    return table.updateIf({
      pk,
      condition: "#signupTicketHash = :new AND #signupTicketConfirmed = :unconf AND #signupState = :pending AND #applicationId = :aid",
      update: "SET #signupTicketHash = :oldHash, #signupTicketExpiresAt = :oldExp, #signupTicketIssuedAt = :oldIss, #signupTicketConfirmed = :conf, #updatedAt = :ts",
      names: {
        "#signupTicketHash": "signupTicketHash",
        "#signupTicketExpiresAt": "signupTicketExpiresAt",
        "#signupTicketIssuedAt": "signupTicketIssuedAt",
        "#signupTicketConfirmed": "signupTicketConfirmed",
        "#signupState": "signupState",
        "#updatedAt": "updatedAt",
        "#applicationId": "applicationId",
      },
      values: {
        ":conf": true,
        ":unconf": false,
        ":new": newHash,
        ":aid": prev.applicationId ?? "",
        ":oldHash": prev.signupTicketHash ?? "",
        ":oldExp": prev.signupTicketExpiresAt ?? 0,
        ":oldIss": prev.signupTicketIssuedAt ?? 0,
        ":pending": SIGNUP_STATE.PENDING,
        ":ts": now(),
      },
    });
  }

  // 확정 쓰기(U → C). 결과: "confirmed" | "not_applied" | "conflict" | "unknown".
  async function confirmOwnTicket(pk, newHash, applicationId) {
    // 세대 조건은 generationCondition 한 곳에서 만든다(D475 R6-m01).
    const gen = generationCondition(applicationId);
    const w = await tryWrite(() => table.updateIf({
      pk,
      condition: `#signupTicketHash = :h AND #signupTicketConfirmed = :unconf AND #signupState = :pending AND ${gen.condition}`,
      update: "SET #signupTicketConfirmed = :conf, #updatedAt = :ts",
      names: { "#signupTicketHash": "signupTicketHash", "#signupTicketConfirmed": "signupTicketConfirmed", "#signupState": "signupState", "#updatedAt": "updatedAt", ...gen.names },
      values: { ":h": newHash, ":unconf": false, ":conf": true, ":pending": SIGNUP_STATE.PENDING, ":ts": now(), ...gen.values },
    }));
    if (w === true) return "confirmed";
    const r = await readRecord(pk);
    if (!r.ok) return "unknown";
    if (!sameGeneration(r.item, applicationId)) return "conflict";
    if (r.item?.signupTicketHash !== newHash) return "conflict";
    return r.item.signupTicketConfirmed === true ? "confirmed" : "not_applied";
  }

  /** 재발급. 이전 토큰을 즉시 무효화한다. 소비된 신청은 거부한다. */
  async function reissueInvite(ctx, { email }) {
    assertOwner(ctx);
    if (!(await verifyNoRetryClient(client))) return { ok: false, reason: "client_unverified" };
    const pk = applicationPk(normalizeEmail(email));
    // 사전 검사 시각. 쓰기 시각(writeAt)은 쓰기 직전에 따로 읽는다.
    const checkAt = now();
    const app = await table.get(pk);
    if (!app) return { ok: false, reason: "not_found" };
    if (app.status !== APPLICATION_STATUS.APPROVED) return { ok: false, reason: "not_approved" };
    // 90일 보관 상한(RPL-464 m01). 소비 여부보다 먼저 판정해, 상한 초과 거부가 소비 상태를 드러내지 않게 한다.
    if (isRetentionExpired(app, checkAt)) return { ok: false, reason: "expired" };
    if (app.consumedAt !== undefined) return { ok: false, reason: "already_consumed" };
    if (app.currentTokenHash === undefined) return { ok: false, reason: "not_issued" };

    const { token, tokenHash } = issueInviteToken(tokenOptions);
    const ts = now();
    const expiresAt = ts + inviteTtlSeconds;
    const nextGen = (app.inviteGen ?? 0) + 1;
    const writeAt = now();
    const retention = retentionCondition(writeAt);
    // 새 토큰 연결 항목과 신청 토큰 갱신을 한 트랜잭션으로 쓴다. 그 사이에 삭제가 끼어도 연결 항목만 남는 일이 없다(D475-M01).
    const w = await tryWrite(() => table.putAndUpdateIf({
      // TTL = 토큰 만료 시각(연결 항목 보관 상한). 비동기 삭제이며 논리 만료는 토큰 만료 판정이 맡는다.
      put: { pk: tokenLookupPk(tokenHash), applicationPk: pk, createdAt: ts, ttl: expiresAt },
      pk,
      // 보존 상한 조건(writeAt 기준)이 걸린 쓰기이므로 충돌 재시도를 하지 않는다(R8-m01).
      maxAttempts: 1,
      // 90일 상한도 쓰기 조건에 든다(RPL-464 m01). 권한 근거(미소비 토큰 교체 계약)는 그대로다.
      condition: `#status = :approved AND #applicationId = :aid AND #currentTokenHash = :old AND #inviteGen = :oldGen AND attribute_not_exists(#consumedAt) AND ${retention.condition}`,
      update: "SET #currentTokenHash = :h, #tokenExpiresAt = :exp, #inviteGen = :gen, #issuedAt = :ts, #updatedAt = :ts",
      names: {
        "#applicationId": "applicationId",
        "#status": "status",
        "#currentTokenHash": "currentTokenHash",
        "#tokenExpiresAt": "tokenExpiresAt",
        "#inviteGen": "inviteGen",
        "#issuedAt": "issuedAt",
        "#consumedAt": "consumedAt",
        "#updatedAt": "updatedAt",
        ...retention.names,
      },
      values: {
        ":aid": app.applicationId,
        ":approved": APPLICATION_STATUS.APPROVED,
        ":old": app.currentTokenHash,
        ":oldGen": app.inviteGen ?? 0,
        ":h": tokenHash,
        ":exp": expiresAt,
        ":gen": nextGen,
        ":ts": ts,
        ...retention.values,
      },
    }));
    if (w === true) return { ok: true, token, expiresAt, inviteGen: nextGen };
    // 조건 실패든 예외든 적용 여부는 재조회로 확인한다. 적용됐으면 토큰을 돌려준다(응답 유실 복구).
    const r = await readRecord(pk);
    if (!r.ok) return { ok: false, reason: "state_unconfirmed", applied: "unknown" };
    if (r.item?.currentTokenHash === tokenHash) return { ok: true, token, expiresAt, inviteGen: nextGen };
    if (r.item !== undefined && isRetentionExpired(r.item, now())) return { ok: false, reason: "expired" };
    if (r.item?.consumedAt !== undefined) return { ok: false, reason: "already_consumed" };
    return { ok: false, reason: "changed" };
  }

  /**
   * 가입 티켓 복구. 결과와 전이는 파일 상단 "상태 전이표"를 따른다.
   * 성공(ok:true)은 확정된 티켓(C)에서만 나온다. 미확정·불명·충돌은 ok:false다.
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
    // 미확정(U) 티켓은 만료 시각과 무관하게 성공 처리하지 않는다. 이긴 요청이 재조회·확정·롤백 중일 수 있다.
    if (app.signupTicketConfirmed === false) return { ok: false, reason: "state_unconfirmed" };

    let looked;
    try {
      looked = await lookupSignupState(identityPort, app.applicationId, normalizeEmail(app.email));
    } catch {
      return { ok: false, reason: "identity_unavailable" };
    }
    const state = looked.state;
    if (state === "completed") return completeFromIdentity(app, async () => looked.accountId, now, table);
    // 재발급은 not_started일 때만 허용한다(D-6). none, in_progress, unknown은 거부한다.
    if (state !== "not_started") return { ok: false, reason: `identity_${state}` };

    // 운영자 재발급(not_started): 티켓이 살아 있어도 새 세대를 낸다(쿠키를 잃은 사용자를 복구하기 위함, Foundation §3.11.6).
    // 이전 티켓 해시는 같은 CAS에서 교체되어 즉시 무효가 된다. 사용자 경로(signup-store)의 resume_signup은 그대로다.
    // 새 세대는 미확정으로 쓴다(CAS).
    const ticket = issueInviteToken(tokenOptions);
    const ts = now();
    const expiresAt = ts + signupTtlSeconds;
    // 새 티켓 연결 항목과 신청 교체를 한 트랜잭션으로 쓴다(D475-M01과 같은 고아 항목 방지).
    const swapped = await tryWrite(() => table.putAndUpdateIf({
      put: { pk: signupTicketPk(ticket.tokenHash), applicationPk: pk, createdAt: ts, ttl: expiresAt },
      pk,
      condition: "#signupState = :pending AND #applicationId = :aid AND #signupTicketHash = :old AND attribute_not_exists(#accountId)",
      update: "SET #signupTicketHash = :h, #signupTicketExpiresAt = :exp, #signupTicketIssuedAt = :ts, #signupTicketConfirmed = :unconf, #updatedAt = :ts",
      names: {
        "#applicationId": "applicationId",
        "#signupState": "signupState",
        "#signupTicketHash": "signupTicketHash",
        "#signupTicketExpiresAt": "signupTicketExpiresAt",
        "#signupTicketIssuedAt": "signupTicketIssuedAt",
        "#signupTicketConfirmed": "signupTicketConfirmed",
        "#accountId": "accountId",
        "#updatedAt": "updatedAt",
      },
      values: { ":aid": app.applicationId, ":pending": SIGNUP_STATE.PENDING, ":old": app.signupTicketHash, ":h": ticket.tokenHash, ":exp": expiresAt, ":ts": ts, ":unconf": false },
    }));
    if (swapped !== true) {
      // 조건 실패든 예외든 적용 여부를 재조회로 판정한다.
      const r = await readRecord(pk);
      if (!r.ok) return { ok: false, reason: "state_unconfirmed", applied: "unknown" };
      // 세대 결합(D475 R6): 다른 세대의 완료 상태를 이 요청의 성공으로 세지 않는다.
      if (!sameGeneration(r.item, app.applicationId)) return { ok: false, reason: "state_unconfirmed" };
      if (r.item?.signupTicketHash !== ticket.tokenHash) {
        if (r.item?.signupState === SIGNUP_STATE.SIGNED_UP) return { ok: true, action: "login", issued: false };
        return { ok: false, reason: "state_unconfirmed" }; // 진 쪽: 이긴 요청의 미확정 세대를 resume하지 않는다
      }
      // 내 해시가 기록돼 있다 = 응답 유실로 적용됨. 이 세대로 계속 진행한다.
    }

    let afterLooked;
    try {
      afterLooked = await lookupSignupState(identityPort, app.applicationId, normalizeEmail(app.email));
    } catch {
      const rolledBack = await rollbackTicket(pk, app, ticket.tokenHash);
      return rolledBack ?? { ok: false, reason: "identity_unavailable" };
    }
    const after = afterLooked.state;
    if (after === "not_started") {
      const c = await confirmOwnTicket(pk, ticket.tokenHash, app.applicationId);
      if (c === "confirmed") return { ok: true, action: "resume_signup", issued: true, ticket: ticket.token, expiresAt };
      if (c === "not_applied") {
        const rolledBack = await rollbackTicket(pk, app, ticket.tokenHash);
        return rolledBack ?? { ok: false, reason: "state_unconfirmed" };
      }
      // 충돌 또는 재조회 실패: 롤백하지 않고 성공도 돌려주지 않는다.
      return c === "unknown" ? { ok: false, reason: "state_unconfirmed", applied: "unknown" } : { ok: false, reason: "state_unconfirmed" };
    }
    if (after === "completed") return completeFromIdentity(app, async () => afterLooked.accountId, now, table);
    const rolledBack = await rollbackTicket(pk, app, ticket.tokenHash);
    return rolledBack ?? { ok: false, reason: `identity_${after}` };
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
    // 새 세대를 기록한 뒤에 호출될 수 있으므로 현재 레코드를 다시 읽어 해시 조건을 맞춘다.
    const current = await tbl.get(app.pk);
    if (!current) return { ok: false, reason: "not_found" };
    // 세대 결합(D475 B): 확정 증거는 이 신청 세대의 것이다. 다시 읽은 레코드가 다른 세대면 아무것도 쓰지 않는다.
    if (current.applicationId !== app.applicationId) return { ok: false, reason: "state_changed" };
    const marked = await markSignedUp(tbl, current, accountId, clock, { requireLiveTicket: false, applicationId: app.applicationId });
    return marked.signedUp ? { ok: true, action: "login", issued: false } : { ok: false, reason: "state_changed" };
  }

  return { reissueInvite, recoverSignupTicket };
}
