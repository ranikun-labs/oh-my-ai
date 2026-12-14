// 베타 초대 저장소 (RPL-464). 순수 모듈이며 HTTP·Lambda에 연결하지 않는다.
//
// 저장 구조(같은 테이블 안의 두 종류 항목):
//   - 신청 레코드(BetaApplication#…): 현재 세대 토큰 해시(currentTokenHash), 만료 시각(tokenExpiresAt),
//     세대 번호(inviteGen), 소비 시각(consumedAt)을 가진다. 상태 판정의 기준이다.
//   - 토큰 조회 항목(BetaInviteToken#<tokenHash>): 토큰 해시 → 신청 pk 포인터뿐이다. 개인정보·원문이 없다.
//     GSI 없이 토큰을 신청으로 찾기 위한 것이다. 이 항목이 있어도 현재 세대가 아니면 거부된다.
//
// 판정 규칙:
//   - 확인(GET, inspectInvite)은 아무것도 쓰지 않는다.
//   - 소비(POST, consumeInvite)는 "현재 세대 해시 일치 AND 미소비 AND 만료 전 AND 승인 상태"를 조건으로 거는 조건부 UpdateItem 한 번이다.
//     동시에 두 요청이 와도 한 번만 성공한다.
//   - 만료는 서버 시각(주입 가능한 now) 기준이고, now >= tokenExpiresAt이면 경계값도 거부한다.
//   - 재발급(reissueInvite)은 Owner 승인 플래그(ownerApproved: true)가 있을 때만 한다. 이전 토큰은 currentTokenHash 교체로 즉시 무효화된다.
//     이미 소비된 신청은 재발급하지 않는다(추천: 가입이 끝난 뒤 새 초대를 주면 같은 이메일로 두 번 가입하는 경로가 생긴다).
//
// 범위 밖: 이메일이 같다는 이유로 기존 계정과 자동 결합하지 않는다. 소비 결과의 email은 가입 흐름이 판단할 때 쓰는 값일 뿐이다.
import {
  APPLICATION_STATUS, SIGNUP_STATE, SIGNUP_TICKET_TTL_SECONDS, applicationPk, createTable, nowSeconds, normalizeEmail,
  BetaInputError, signupTicketPk, tokenLookupPk,
} from "./common.mjs";
import {
  INVITE_TTL_SECONDS, hashInviteToken, isWellFormedInviteToken, issueInviteToken,
} from "./invite-token.mjs";

export function createInviteStore({
  client, commands, tableName, now = nowSeconds, ttlSeconds = INVITE_TTL_SECONDS, randomBytes,
}) {
  const table = createTable({ client, commands, tableName });
  const tokenOptions = randomBytes ? { randomBytes } : {};

  // 토큰 → 현재 유효한 신청인지 판정한다. 쓰기는 하지 않는다.
  async function resolveToken(token) {
    if (!isWellFormedInviteToken(token)) return { ok: false, reason: "invalid" };
    const hash = hashInviteToken(token);
    const lookup = await table.get(tokenLookupPk(hash));
    if (!lookup || typeof lookup.applicationPk !== "string") return { ok: false, reason: "invalid" };
    const app = await table.get(lookup.applicationPk);
    if (!app) return { ok: false, reason: "invalid" };
    if (app.status !== APPLICATION_STATUS.APPROVED) return { ok: false, reason: "not_approved" };
    if (app.currentTokenHash !== hash) return { ok: false, reason: "replaced" };
    if (app.consumedAt !== undefined) return { ok: false, reason: "consumed" };
    if (!(now() < app.tokenExpiresAt)) return { ok: false, reason: "expired" };
    return { ok: true, app };
  }

  /**
   * 발급. 승인된 신청에만 최초 1회 발급한다.
   * 반환 token은 이 반환값으로만 나간다. 저장되는 것은 해시다.
   */
  async function issueInvite({ email }) {
    const pk = applicationPk(normalizeEmail(email));
    const app = await table.get(pk);
    if (!app) return { ok: false, reason: "not_found" };
    if (app.status !== APPLICATION_STATUS.APPROVED) return { ok: false, reason: "not_approved" };
    if (app.currentTokenHash !== undefined) return { ok: false, reason: "already_issued" };

    const { token, tokenHash } = issueInviteToken(tokenOptions);
    const ts = now();
    const expiresAt = ts + ttlSeconds;
    // 조회 항목을 먼저 쓴다. 뒤의 조건부 갱신이 실패하면 남는 항목은 현재 세대가 아니므로 무해하다.
    const lookupCreated = await table.putIfAbsent({ pk: tokenLookupPk(tokenHash), applicationPk: pk, createdAt: ts });
    if (!lookupCreated) throw new Error("초대 조회 항목 충돌");

    const issued = await table.updateIf({
      pk,
      condition: "#status = :approved AND attribute_not_exists(#currentTokenHash)",
      update: "SET #currentTokenHash = :h, #tokenExpiresAt = :exp, #inviteGen = :gen, #issuedAt = :ts, #updatedAt = :ts",
      names: {
        "#status": "status",
        "#currentTokenHash": "currentTokenHash",
        "#tokenExpiresAt": "tokenExpiresAt",
        "#inviteGen": "inviteGen",
        "#issuedAt": "issuedAt",
        "#updatedAt": "updatedAt",
      },
      values: { ":approved": APPLICATION_STATUS.APPROVED, ":h": tokenHash, ":exp": expiresAt, ":gen": 1, ":ts": ts },
    });
    if (issued) return { ok: true, token, expiresAt, inviteGen: 1 };
    const after = await table.get(pk);
    if (!after) return { ok: false, reason: "not_found" };
    if (after.status !== APPLICATION_STATUS.APPROVED) return { ok: false, reason: "not_approved" };
    return { ok: false, reason: "already_issued" };
  }

  /** 확인(GET용). 상태를 바꾸지 않는다. 유효하면 화면에 보일 최소 정보만 돌려준다. */
  async function inspectInvite({ token }) {
    const r = await resolveToken(token);
    if (!r.ok) return { ok: false, reason: r.reason };
    return { ok: true, name: r.app.name, expiresAt: r.app.tokenExpiresAt };
  }

  /**
   * 소비(POST용). 성공은 정확히 한 번이다. 같은 토큰의 동시 요청 중 하나만 성공하고 나머지는 consumed를 받는다.
   * 주의: 소비 후 가입 단계가 실패해도 토큰은 되살리지 않는다(재발급은 Owner 승인으로만).
   */
  async function consumeInvite({ token }) {
    const r = await resolveToken(token);
    if (!r.ok) return { ok: false, reason: r.reason };
    const { app } = r;
    // 소비와 같은 조건부 갱신에서 가입 티켓을 함께 건다(신청 상태: consumed → signup_pending).
    // 티켓은 초대 토큰과 별개의 랜덤 값이며, 저장은 해시만 한다.
    const ticket = issueInviteToken(tokenOptions);
    const ts = now();
    const ticketExpiresAt = ts + SIGNUP_TICKET_TTL_SECONDS;
    const ticketLinked = await table.putIfAbsent({ pk: signupTicketPk(ticket.tokenHash), applicationPk: app.pk, createdAt: ts });
    if (!ticketLinked) throw new Error("가입 티켓 조회 항목 충돌");
    const consumed = await table.updateIf({
      pk: app.pk,
      condition: "#status = :approved AND #currentTokenHash = :h AND #tokenExpiresAt = :exp AND attribute_not_exists(#consumedAt)",
      update: "SET #consumedAt = :ts, #updatedAt = :ts, #signupState = :pending, #signupTicketHash = :th, #signupTicketExpiresAt = :texp",
      names: {
        "#status": "status",
        "#currentTokenHash": "currentTokenHash",
        "#tokenExpiresAt": "tokenExpiresAt",
        "#consumedAt": "consumedAt",
        "#updatedAt": "updatedAt",
        "#signupState": "signupState",
        "#signupTicketHash": "signupTicketHash",
        "#signupTicketExpiresAt": "signupTicketExpiresAt",
      },
      values: {
        ":approved": APPLICATION_STATUS.APPROVED,
        ":h": app.currentTokenHash,
        ":exp": app.tokenExpiresAt,
        ":ts": ts,
        ":pending": SIGNUP_STATE.PENDING,
        ":th": ticket.tokenHash,
        ":texp": ticketExpiresAt,
      },
    });
    if (consumed) {
      return { ok: true, email: app.email, name: app.name, signupTicket: ticket.token, signupTicketExpiresAt: ticketExpiresAt };
    }
    const after = await table.get(app.pk);
    return { ok: false, reason: after?.consumedAt !== undefined ? "consumed" : "replaced" };
  }

  /**
   * 재발급. ownerApproved가 true일 때만 동작한다(그 밖이면 던진다).
   * 이전 토큰은 currentTokenHash 교체로 즉시 무효화된다. 세대 번호를 함께 확인하는 조건부 갱신이다.
   */
  async function reissueInvite({ email, ownerApproved }) {
    if (ownerApproved !== true) {
      throw new BetaInputError("재발급에는 Owner 승인 플래그(ownerApproved: true)가 필요하다");
    }
    const pk = applicationPk(normalizeEmail(email));
    const app = await table.get(pk);
    if (!app) return { ok: false, reason: "not_found" };
    if (app.status !== APPLICATION_STATUS.APPROVED) return { ok: false, reason: "not_approved" };
    if (app.consumedAt !== undefined) return { ok: false, reason: "already_consumed" };
    if (app.currentTokenHash === undefined) return { ok: false, reason: "not_issued" };

    const { token, tokenHash } = issueInviteToken(tokenOptions);
    const ts = now();
    const expiresAt = ts + ttlSeconds;
    const nextGen = (app.inviteGen ?? 0) + 1;
    const lookupCreated = await table.putIfAbsent({ pk: tokenLookupPk(tokenHash), applicationPk: pk, createdAt: ts });
    if (!lookupCreated) throw new Error("초대 조회 항목 충돌");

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

  return { issueInvite, inspectInvite, consumeInvite, reissueInvite };
}
