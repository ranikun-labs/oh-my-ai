// 가입 티켓 전달 게이트 (RPL-464, 계약 platform-v2-auth-contract §3.11.7). 공개 경로 모듈이다. operator.mjs를 import하지 않는다.
//
// 순서(MUST): 초대 소비 성공 → Identity reserveSignup 확정 → 그 뒤에만 가입 티켓을 돌려준다(쿠키 전달).
//   - reserveSignup이 던지거나, 응답이 형식에 맞지 않거나, 만료 값이 다르면 "확정 불명"이다. 티켓은 돌려주지 않는다(fail-closed).
//   - 초대는 되살리지 않는다. 불명 상태 복구는 재발급(Owner, not_started에서만)으로 한다.
//   - 세대(generation)는 Identity 응답이 정본이다. Beta는 자체 세대를 세지 않는다.
//
// 소유 결합값(owner_hmac)은 Beta가 계산하지 않는다(Identity 계약 #105). Beta는 정규화 이메일(ownerEmail)만 넘기고,
//   HMAC 키는 Identity 안에만 있다. 결합값은 Identity 소유권 비교에만 쓰며 인증 수단이 아니다.
//   reserve 불명 뒤 "none 상태에서 같은 입력으로 재예약"하는 경로는 아직 없다(operator 쪽 설계 필요).
import { isLive, nowSeconds, normalizeEmail } from "./common.mjs";
import { hashInviteToken } from "./invite-token.mjs";

const GENERATION_FIRST = 0; // 계약 §3.11.7-3: 신규 예약의 직전 세대는 0이다.
const GENERATION_NEXT = GENERATION_FIRST + 1; // Identity는 조건 generation=:g로 대조해 +1 한 값을 돌려준다. 신규 예약 응답은 1이어야 한다.

// Identity HTTP 응답의 만료는 ISO-8601 문자열(UTC 또는 오프셋)이다. Beta 내부는 epoch 초를 쓰므로 명시적으로 변환한다.
// 형식이 맞지 않거나 초 단위가 아니면 null을 돌려주고, 호출자는 확정 불명으로 처리한다.
const ISO_8601_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?(Z|[+-]\d{2}:\d{2})$/;
function isoToEpochSeconds(value) {
  if (typeof value !== "string" || !ISO_8601_RE.test(value)) return null;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms) || ms % 1000 !== 0) return null;
  return ms / 1000;
}

// 계약 §3.11.7: 예약 응답은 세 필수 속성(generation·ticketHash·ticketExpiresAt)이 모두 있어야 하고,
// ticketHash·ticketExpiresAt이 보낸 값과 같아야 하며, 만료가 판정 시각 기준으로 아직 살아 있어야 한다.
// 하나라도 빠지거나 어긋나면 확정 불명으로 보고 티켓을 돌려주지 않는다(fail-closed).
function isConfirmedReserveResponse(res, { ticketHash, ticketExpiresAt, at }) {
  if (res === null || typeof res !== "object") return false;
  if (res.generation === undefined || res.ticketHash === undefined || res.ticketExpiresAt === undefined) return false;
  if (res.generation !== GENERATION_NEXT) return false;
  if (res.ticketHash !== ticketHash) return false;
  const expiresAt = isoToEpochSeconds(res.ticketExpiresAt);
  if (expiresAt === null || expiresAt !== ticketExpiresAt) return false;
  // 만료 판정은 단일 기준(isLive: 판정 시각 + δ < 만료)을 쓴다. 이미 지났거나 여유 안이면 거부한다.
  return isLive(at, expiresAt);
}

/**
 * 초대 소비 + 가입 예약 + 티켓 전달 판정을 한 번에 한다.
 * 반환: 성공이면 { ok: true, email, name, signupTicket, signupTicketExpiresAt, generation }.
 *       실패면 { ok: false, reason } (reason: consume 사유 또는 "reserve_unconfirmed"). 실패 때는 티켓을 돌려주지 않는다.
 */
export function createSignupGate({ inviteStore, identityPort, now = nowSeconds }) {
  if (typeof inviteStore?.consumeInvite !== "function") throw new Error("inviteStore.consumeInvite 주입이 없다");
  if (typeof identityPort?.reserveSignup !== "function") throw new Error("identityPort.reserveSignup 주입이 없다");
  if (typeof inviteStore?.recordReservedGeneration !== "function") throw new Error("inviteStore.recordReservedGeneration 주입이 없다");

  async function acceptInvite({ token }) {
    const consumed = await inviteStore.consumeInvite({ token });
    if (!consumed.ok) return { ok: false, reason: consumed.reason };

    const { applicationId, email, name, signupTicket, signupTicketExpiresAt } = consumed;
    const ownerEmail = normalizeEmail(email);
    const ticketHash = hashInviteToken(signupTicket);
    let res;
    try {
      res = await identityPort.reserveSignup({
        applicationId,
        ownerEmail,
        ticketHash,
        ticketExpiresAt: signupTicketExpiresAt,
        generation: GENERATION_FIRST,
      });
    } catch {
      return { ok: false, reason: "reserve_unconfirmed" };
    }
    if (!isConfirmedReserveResponse(res, { ticketHash, ticketExpiresAt: signupTicketExpiresAt, at: now() })) {
      return { ok: false, reason: "reserve_unconfirmed" };
    }
    // 세대를 신청 항목에 남긴 뒤에만 티켓을 돌려준다. 기록하지 못하면 티켓을 주지 않는다(fail-closed, 복구는 Owner 재발급).
    let recorded = false;
    try {
      recorded = await inviteStore.recordReservedGeneration({ email, applicationId, ticketHash, generation: res.generation });
    } catch {
      recorded = false;
    }
    if (recorded !== true) return { ok: false, reason: "reserve_unconfirmed" };
    return { ok: true, email, name, signupTicket, signupTicketExpiresAt, generation: res.generation };
  }

  return { acceptInvite };
}
