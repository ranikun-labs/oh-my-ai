// 베타 가입 판정·완료 (RPL-464, Owner 결정 2026-12-14). 공개 경로 모듈이다. 순수 모듈이며 HTTP·Lambda에 연결하지 않는다.
//
// 이 모듈은 Owner 전용 작업(가입 티켓 복구, 재발급)을 하지 않는다. 그 기능은 operator.mjs에만 있고, 이 모듈은 operator.mjs를 import하지 않는다(정적 테스트로 고정).
//
// 원칙:
//   - 이미 소비된 초대 토큰은 재발급하거나 되살리지 않는다.
//   - 가입 판정·완료는 가입 티켓(현재 세대, 만료 전)으로만 시작한다. 티켓은 초대 토큰과 별개의 랜덤 값이고 저장은 해시만 한다.
//   - 계정은 이메일 일치로 결합하지 않는다. Identity 포트가 신청 ID에 연결해 준 계정만 결합한다.
//   - 소유 증명: 유효한 가입 티켓 해시 + Identity가 돌려준 accountId. applicationId만으로는 아무 것도 되지 않는다(common.mjs 주석과 테스트로 고정).
//   - Identity 조회가 실패하면 fail-closed: 상태를 바꾸지 않는다.
//
// 상태 순서: consumed(초대 토큰 소비) → signup_pending(가입 티켓) → signed_up(계정 연결 기록). 앞으로만 간다.
//
// 기능별 IAM 분리는 인프라 PR의 몫이다. 이 모듈은 주입받은 DynamoDB 클라이언트와 identityPort만 쓴다.
import { SIGNUP_STATE, createTable, lookupAccount, markSignedUp, nowSeconds, signupTicketPk } from "./common.mjs";
import { hashInviteToken, isWellFormedInviteToken } from "./invite-token.mjs";

export function createSignupStore({ client, commands, tableName, identityPort, now = nowSeconds }) {
  const table = createTable({ client, commands, tableName });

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

  /**
   * 복구 판정(사용자 진입 시). identityPort로 계정 존재를 먼저 본다.
   * 반환 action:
   *   - login: 계정이 이미 연결됨(signed_up으로 정리). 기존 로그인으로 안내한다.
   *   - resume_signup: 계정 없음, 가입 티켓 유효. 같은 티켓으로 가입을 이어 간다.
   *   - owner_recovery_required: 계정 없음, 가입 티켓 만료. 자동 발급하지 않는다(Owner 복구 대상).
   *   - invalid: 티켓이 유효하지 않음. 상태를 바꾸지 않는다.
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
      const marked = await markSignedUp(table, app, accountId, now);
      return marked.signedUp ? { action: "login" } : { action: "unavailable", reason: "state_changed" };
    }
    // 조회 뒤 시각을 다시 본다(조회 중 만료 경계를 넘었을 수 있다).
    return now() < app.signupTicketExpiresAt
      ? { action: "resume_signup", expiresAt: app.signupTicketExpiresAt }
      : { action: "owner_recovery_required" };
  }

  /**
   * 가입 완료 표시. 유효한 티켓이 있고 Identity가 신청 ID에 연결해 준 계정이 있을 때만 signed_up으로 바꾼다.
   * 같은 완료 요청이 여러 번 와도 전이는 한 번이다(두 번째부터 changed: false).
   * 만료 경계: 조회 뒤 시각을 다시 확인해, 만료 이후에 쓰는 일이 없도록 한다.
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
    if (!(now() < app.signupTicketExpiresAt)) return { ok: false, reason: "ticket_expired" };

    const marked = await markSignedUp(table, app, accountId, now);
    if (marked.changed) return { ok: true, changed: true, status: SIGNUP_STATE.SIGNED_UP };
    if (marked.signedUp) return { ok: true, changed: false, status: SIGNUP_STATE.SIGNED_UP };
    return { ok: false, reason: "state_changed" };
  }

  return { resolveSignupState, completeSignup };
}
