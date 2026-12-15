// 가입 티켓 전달 게이트 (RPL-464, 계약 platform-v2-auth-contract §3.11.7). 공개 경로 모듈이다. operator.mjs를 import하지 않는다.
//
// 순서(MUST): 초대 소비 성공 → Identity reserveSignup 확정 → 그 뒤에만 가입 티켓을 돌려준다(쿠키 전달).
//   - reserveSignup이 던지거나, 응답이 형식에 맞지 않거나, 만료 값이 다르면 "확정 불명"이다. 티켓은 돌려주지 않는다(fail-closed).
//   - 초대는 되살리지 않는다. 불명 상태 복구는 재발급(Owner, not_started에서만)으로 한다.
//   - 세대(generation)는 Identity 응답이 정본이다. Beta는 자체 세대를 세지 않는다.
//
// 미해결(활성화 전 필수, 이 파일의 범위 밖): ownerBinding 값(계약 D-5 미정). 호출자(조립 지점)가 값을 준다.
//   reserve 불명 뒤 "none 상태에서 같은 입력으로 재예약"하는 경로는 아직 없다(operator 쪽 설계 필요).
import { BetaInputError } from "./common.mjs";
import { hashInviteToken } from "./invite-token.mjs";

const GENERATION_FIRST = 0; // 계약 §3.11.7-3: 신규 예약의 직전 세대는 0이다.

function isWellFormedReserveResponse(res, ticketExpiresAt) {
  if (res === null || typeof res !== "object") return false;
  if (!Number.isInteger(res.generation) || res.generation < 1) return false;
  // 응답에 만료가 있으면 입력과 같아야 한다(다르면 확정 불명으로 본다).
  if (res.ticketExpiresAt !== undefined && res.ticketExpiresAt !== ticketExpiresAt) return false;
  return true;
}

/**
 * 초대 소비 + 가입 예약 + 티켓 전달 판정을 한 번에 한다.
 * 반환: 성공이면 { ok: true, email, name, signupTicket, signupTicketExpiresAt, generation }.
 *       실패면 { ok: false, reason } (reason: consume 사유 또는 "reserve_unconfirmed"). 실패 때는 티켓을 돌려주지 않는다.
 */
export function createSignupGate({ inviteStore, identityPort, ownerBinding }) {
  if (typeof inviteStore?.consumeInvite !== "function") throw new Error("inviteStore.consumeInvite 주입이 없다");
  if (typeof identityPort?.reserveSignup !== "function") throw new Error("identityPort.reserveSignup 주입이 없다");
  if (typeof ownerBinding !== "string" || ownerBinding.length === 0) throw new BetaInputError("ownerBinding 주입이 없다(계약 D-5 미정)");

  async function acceptInvite({ token }) {
    const consumed = await inviteStore.consumeInvite({ token });
    if (!consumed.ok) return { ok: false, reason: consumed.reason };

    const { applicationId, email, name, signupTicket, signupTicketExpiresAt } = consumed;
    const ticketHash = hashInviteToken(signupTicket);
    let res;
    try {
      res = await identityPort.reserveSignup({
        applicationId,
        ownerBinding,
        ticketHash,
        ticketExpiresAt: signupTicketExpiresAt,
        generation: GENERATION_FIRST,
      });
    } catch {
      return { ok: false, reason: "reserve_unconfirmed" };
    }
    if (!isWellFormedReserveResponse(res, signupTicketExpiresAt)) return { ok: false, reason: "reserve_unconfirmed" };
    return { ok: true, email, name, signupTicket, signupTicketExpiresAt, generation: res.generation };
  }

  return { acceptInvite };
}
