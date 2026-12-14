// 베타 가입 진행 상태·가입 티켓·복구 판정 (RPL-464, Owner 결정 2026-12-14). 순수 모듈이며 HTTP·Lambda에 연결하지 않는다.
//
// 원칙:
//   - 이미 소비된 초대 토큰은 재발급하거나 되살리지 않는다.
//   - 가입이 끝나지 않은 사용자의 복구는 가입 티켓으로만 한다. 티켓은 초대 토큰과 별개의 랜덤 값이다(저장은 해시만).
//   - 계정은 이메일 일치로 결합하지 않는다. Identity 포트가 "신청 ID → 계정 ID"를 돌려준 경우에만 결합한다.
//   - Identity 조회가 실패하면 fail-closed다: 상태를 바꾸지 않고 unavailable/identity_unavailable을 돌려준다.
//   - 계정 ID는 Identity 포트가 돌려준 값만 기록한다.
//
// 상태 순서: consumed(초대 토큰 소비, consumedAt) → signup_pending(가입 티켓 발급) → signed_up(계정 연결 기록).
//   signup_pending → signed_up 전이는 조건부 갱신 한 번이다. 같은 완료 요청이 두 번 와도 한 번만 전이한다.
//
// 기능별 IAM 분리는 인프라 PR의 몫이다. 이 모듈은 주입받은 DynamoDB 클라이언트와 identityPort만 쓴다.
//
// 범위 밖: 가입 메일 발송, 계정 생성 자체(Identity 쪽 책임), HTTP 응답 매핑(응답에 상태 세부를 노출하지 않는 것은 호출 계층이 맞춘다).
import {
  ACCOUNT_ID_FORMAT, APPLICATION_STATUS, BetaInputError, SIGNUP_STATE, SIGNUP_TICKET_TTL_SECONDS, applicationPk,
  createTable, nowSeconds, normalizeEmail, signupTicketPk,
} from "./common.mjs";
import { hashInviteToken, isWellFormedInviteToken, issueInviteToken } from "./invite-token.mjs";

/**
 * identityPort.findAccountByApplicationId(applicationId) → { accountId } | null.
 * 조회 실패·형식 오류는 던진다(호출자가 fail-closed로 처리한다).
 */
async function lookupAccount(identityPort, applicationId) {
  if (typeof identityPort?.findAccountByApplicationId !== "function") {
    throw new Error("identityPort.findAccountByApplicationId 주입이 없다");
  }
  const found = await identityPort.findAccountByApplicationId(applicationId);
  if (found === null || found === undefined) return null;
  if (typeof found.accountId !== "string" || !ACCOUNT_ID_FORMAT.test(found.accountId)) {
    throw new Error("identityPort 응답 형식이 맞지 않다");
  }
  return found.accountId;
}

export function createSignupStore({
  client, commands, tableName, identityPort, now = nowSeconds, randomBytes,
}) {
  const table = createTable({ client, commands, tableName });
  const ticketOptions = randomBytes ? { randomBytes } : {};

  // 가입 티켓 → 신청 항목. 현재 티켓 해시와 일치할 때만 유효하다(재발급된 이전 티켓은 거부).
  async function resolveTicket(ticket) {
    if (!isWellFormedInviteToken(ticket)) return { ok: false, reason: "invalid" };
    const hash = hashInviteToken(ticket);
    const link = await table.get(signupTicketPk(hash));
    if (!link || typeof link.applicationPk !== "string") return { ok: false, reason: "invalid" };
    const app = await table.get(link.applicationPk);
    if (!app || app.signupTicketHash === undefined) return { ok: false, reason: "invalid" };
    if (app.signupTicketHash !== hash) return { ok: false, reason: "replaced" };
    return { ok: true, app };
  }

  // signup_pending → signed_up 조건부 전이. 계정 ID는 Identity가 돌려준 값만 쓴다.
  async function markSignedUp(app, accountId) {
    const changed = await table.updateIf({
      pk: app.pk,
      condition: "#signupState = :pending AND #signupTicketHash = :h AND attribute_not_exists(#accountId)",
      update: "SET #signupState = :to, #accountId = :acc, #signedUpAt = :ts, #updatedAt = :ts",
      names: {
        "#signupState": "signupState",
        "#signupTicketHash": "signupTicketHash",
        "#accountId": "accountId",
        "#signedUpAt": "signedUpAt",
        "#updatedAt": "updatedAt",
      },
      values: { ":pending": SIGNUP_STATE.PENDING, ":h": app.signupTicketHash, ":to": SIGNUP_STATE.SIGNED_UP, ":acc": accountId, ":ts": now() },
    });
    if (changed) return { changed: true };
    const after = await table.get(app.pk);
    return { changed: false, signedUp: after?.signupState === SIGNUP_STATE.SIGNED_UP };
  }

  /**
   * 복구 판정(사용자 진입 시). identityPort로 계정 존재를 먼저 본다.
   * 반환 action:
   *   - login: 계정이 이미 연결됨(signed_up으로 정리). 기존 로그인으로 안내한다.
   *   - resume_signup: 계정 없음, 가입 티켓 유효. 같은 티켓으로 가입을 이어 간다.
   *   - owner_recovery_required: 계정 없음, 가입 티켓 만료. 자동 발급하지 않는다(Owner 복구 대상).
   *   - invalid: 티켓이 유효하지 않음(형식 오류·재발급으로 교체됨 등). 상태를 바꾸지 않는다.
   *   - unavailable: Identity 조회 실패. 상태를 바꾸지 않는다(fail-closed).
   */
  async function resolveSignupState({ ticket }) {
    const r = await resolveTicket(ticket);
    if (!r.ok) return { action: "invalid", reason: r.reason };
    const { app } = r;
    if (app.signupState === SIGNUP_STATE.SIGNED_UP) return { action: "login" };
    if (app.signupState !== SIGNUP_STATE.PENDING) return { action: "invalid", reason: "not_pending" };

    let accountId;
    try {
      accountId = await lookupAccount(identityPort, app.applicationId);
    } catch {
      return { action: "unavailable" };
    }
    if (accountId) {
      const marked = await markSignedUp(app, accountId);
      return marked.changed || marked.signedUp ? { action: "login" } : { action: "unavailable", reason: "state_changed" };
    }
    return now() < app.signupTicketExpiresAt
      ? { action: "resume_signup", expiresAt: app.signupTicketExpiresAt }
      : { action: "owner_recovery_required" };
  }

  /**
   * 가입 완료 표시. Identity가 신청 ID에 연결해 준 계정이 있을 때만 signed_up으로 바꾼다.
   * 같은 완료 요청이 여러 번 와도 전이는 한 번이다(두 번째부터 changed: false).
   */
  async function completeSignup({ ticket }) {
    const r = await resolveTicket(ticket);
    if (!r.ok) return { ok: false, reason: r.reason };
    const { app } = r;
    if (app.signupState === SIGNUP_STATE.SIGNED_UP) return { ok: true, changed: false, status: SIGNUP_STATE.SIGNED_UP };
    if (app.signupState !== SIGNUP_STATE.PENDING) return { ok: false, reason: "not_pending" };
    if (!(now() < app.signupTicketExpiresAt)) return { ok: false, reason: "ticket_expired" };

    let accountId;
    try {
      accountId = await lookupAccount(identityPort, app.applicationId);
    } catch {
      return { ok: false, reason: "identity_unavailable" };
    }
    if (!accountId) return { ok: false, reason: "account_not_found" };

    const marked = await markSignedUp(app, accountId);
    if (marked.changed) return { ok: true, changed: true, status: SIGNUP_STATE.SIGNED_UP };
    if (marked.signedUp) return { ok: true, changed: false, status: SIGNUP_STATE.SIGNED_UP };
    return { ok: false, reason: "state_changed" };
  }

  /**
   * Owner 복구(ownerApproved가 true일 때만). 계정이 없고 가입 티켓이 만료된 신청에 새 가입 티켓을 1개 발급한다.
   * 초대 토큰은 소비된 상태 그대로다. 같은 요청을 반복해도 멱등하다:
   *   - 계정이 생겼으면 login, 현재 티켓이 아직 유효하면 새로 발급하지 않고 resume_signup(issued: false).
   *   - 동시에 두 번 와도 조건부 갱신 한 번만 새 티켓을 낸다. 진 쪽은 issued: false.
   */
  async function recoverSignupTicket({ email, ownerApproved }) {
    if (ownerApproved !== true) {
      throw new BetaInputError("가입 티켓 복구에는 Owner 승인 플래그(ownerApproved: true)가 필요하다");
    }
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
      const marked = await markSignedUp(app, accountId);
      return marked.changed || marked.signedUp
        ? { ok: true, action: "login", issued: false }
        : { ok: false, reason: "state_changed" };
    }
    if (now() < app.signupTicketExpiresAt) {
      return { ok: true, action: "resume_signup", issued: false, expiresAt: app.signupTicketExpiresAt };
    }

    const ticket = issueInviteToken(ticketOptions);
    const ts = now();
    const expiresAt = ts + SIGNUP_TICKET_TTL_SECONDS;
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

  return { resolveSignupState, completeSignup, recoverSignupTicket };
}
