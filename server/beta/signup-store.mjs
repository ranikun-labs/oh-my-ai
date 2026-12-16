// 베타 가입 판정·완료 (RPL-464, Owner 결정 2026-12-14). 공개 경로 모듈이다. 순수 모듈이며 HTTP·Lambda에 연결하지 않는다.
//
// 이 모듈은 Owner 전용 작업(가입 티켓 복구, 재발급)을 하지 않는다. 그 기능은 operator.mjs에만 있고, 이 모듈은 operator.mjs를 import하지 않는다(정적 테스트로 고정).
//
// 원칙:
//   - 이미 소비된 초대 토큰은 재발급하거나 되살리지 않는다.
//   - 정상 완료는 가입 티켓(현재 세대, 만료 전)과 Identity 확정 상태("completed")와 계정 ID가 모두 있을 때만 한다.
//   - 부분 실패 복구는 Identity가 "completed"(계정 생성 확정)를 보여줄 때만 한다. 만료와 무관하게 상태만 signed_up으로 정리한다.
//     새 계정·권한은 추가하지 않는다. 확정 증거가 없으면 거부한다.
//   - 계정은 이메일 일치로 결합하지 않는다. 신청 ID 기준으로만 결합한다.
//   - 소유 증명: 유효한 가입 티켓 해시 + Identity가 돌려준 accountId. applicationId만으로는 아무 것도 되지 않는다(common.mjs 주석과 테스트로 고정).
//   - Identity 조회가 실패하거나 상태가 확정이 아니면 fail-closed: 상태를 바꾸지 않는다.
//
// 상태 순서: consumed(초대 토큰 소비) → signup_pending(가입 티켓) → signed_up(계정 연결 기록). 앞으로만 간다.
//
// 기능별 IAM 분리는 인프라 PR의 몫이다. 이 모듈은 주입받은 DynamoDB 클라이언트와 identityPort만 쓴다.
import { SIGNUP_STATE, createTable, isLive, lookupAccount, lookupSignupState, markSignedUp, nowSeconds, signupTicketPk, verifyNoRetryClient } from "./common.mjs";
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
   * 복구 판정(사용자 진입 시). Identity 확정 상태를 먼저 본다.
   * 반환 action:
   *   - login: Identity가 계정 생성을 확정(completed)했고, 신청 상태를 signed_up으로 정리했다(만료와 무관).
   *   - resume_signup: 확정 계정 없음(none), 가입 티켓 유효. 같은 티켓으로 가입을 이어 간다.
   *   - owner_recovery_required: 확정 계정 없음(none), 가입 티켓 만료. 자동 발급하지 않는다(Owner 복구 대상).
   *   - invalid: 티켓이 유효하지 않음. 상태를 바꾸지 않는다.
   *   - unavailable: Identity 조회 실패, 진행 중(in_progress), 알 수 없음(unknown), 증거 부족. 상태를 바꾸지 않는다(fail-closed).
   */
  async function resolveSignupState({ ticket }) {
    const r = await resolveTicket(ticket);
    if (!r.ok) return { action: "invalid", reason: r.reason };
    const { app } = r;
    if (app.signupState === SIGNUP_STATE.SIGNED_UP) return { action: "login" };
    if (app.signupState !== SIGNUP_STATE.PENDING) return { action: "invalid", reason: "not_pending" };

    let state;
    try {
      state = await lookupSignupState(identityPort, app.applicationId);
    } catch {
      return { action: "unavailable" };
    }
    if (state === "completed") {
      // 부분 실패 복구: 확정 증거가 있을 때만 계정 ID를 받아 상태만 정리한다. 만료 검사는 하지 않는다.
      let accountId;
      try {
        accountId = await lookupAccount(identityPort, app.applicationId);
      } catch {
        return { action: "unavailable" };
      }
      if (!accountId) return { action: "unavailable", reason: "evidence_missing" };
      if (!(await verifyNoRetryClient(client))) return { action: "unavailable", reason: "client_unverified" };
      const marked = await markSignedUp(table, app, accountId, now, { requireLiveTicket: false, applicationId: app.applicationId });
      return marked.signedUp ? { action: "login" } : { action: "unavailable", reason: "state_changed" };
    }
    // not_started: 가입이 시작되지 않았다. 티켓이 유효하면 재개, 만료됐으면 Owner 재발급 안내(쿠키 유실·만료 포함).
    // 조회 뒤 시각을 다시 본다(조회 중 만료 경계를 넘었을 수 있다).
    if (state === "not_started") {
      return isLive(now(), app.signupTicketExpiresAt)
        ? { action: "resume_signup", expiresAt: app.signupTicketExpiresAt }
        : { action: "owner_recovery_required" };
    }
    // none: 같은 입력으로 reserveSignup을 재시도하는 경로만 허용된다. 이 모듈에는 reserve 호출이 없으므로 거부한다.
    if (state === "none") return { action: "unavailable", reason: "reserve_retry_required" };
    // in_progress, unknown: 처리 방식을 유지한다(거부).
    return { action: "unavailable", reason: state };
  }

  /**
   * 정상 가입 완료. 유효한 티켓, Identity 확정 상태 "completed", 계정 ID가 모두 있을 때만 signed_up으로 바꾼다.
   * 쓰기 조건에 "티켓 만료 > 쓰는 순간 시각"을 넣어, 만료 경계와 경합해도 만료 뒤에는 쓰지 않는다.
   * 같은 완료 요청이 여러 번 와도 전이는 한 번이다(두 번째부터 changed: false).
   */
  async function completeSignup({ ticket }) {
    if (!(await verifyNoRetryClient(client))) return { ok: false, reason: "client_unverified" };
    const r = await resolveTicket(ticket);
    if (!r.ok) return { ok: false, reason: r.reason };
    const { app } = r;
    if (app.signupState === SIGNUP_STATE.SIGNED_UP) return { ok: true, changed: false, status: SIGNUP_STATE.SIGNED_UP };
    if (app.signupState !== SIGNUP_STATE.PENDING) return { ok: false, reason: "not_pending" };
    if (!isLive(now(), app.signupTicketExpiresAt)) return { ok: false, reason: "ticket_expired" };

    let state;
    let accountId;
    try {
      state = await lookupSignupState(identityPort, app.applicationId);
      if (state === "completed") accountId = await lookupAccount(identityPort, app.applicationId);
    } catch {
      return { ok: false, reason: "identity_unavailable" };
    }
    if (state !== "completed") return { ok: false, reason: state === "none" ? "account_not_found" : `identity_${state}` };
    if (!accountId) return { ok: false, reason: "account_not_found" };
    if (!isLive(now(), app.signupTicketExpiresAt)) return { ok: false, reason: "ticket_expired" };

    const marked = await markSignedUp(table, app, accountId, now, { requireLiveTicket: true, applicationId: app.applicationId });
    if (marked.changed) return { ok: true, changed: true, status: SIGNUP_STATE.SIGNED_UP };
    if (marked.signedUp) return { ok: true, changed: false, status: SIGNUP_STATE.SIGNED_UP };
    return { ok: false, reason: isLive(now(), app.signupTicketExpiresAt) ? "state_changed" : "ticket_expired" };
  }

  return { resolveSignupState, completeSignup };
}
