// 베타 초대 저장소 (RPL-464). 순수 모듈이며 HTTP·Lambda에 연결하지 않는다.
//
// 저장 구조(같은 테이블 안의 두 종류 항목):
//   - 신청 레코드(BetaApplication#…): 현재 세대 토큰 해시(currentTokenHash), 만료 시각(tokenExpiresAt),
//     세대 번호(inviteGen), 소비 시각(consumedAt)을 가진다. 상태 판정의 기준이다.
//   - 토큰 조회 항목(BetaInviteToken#<tokenHash>): 토큰 해시 → 신청 pk 포인터뿐이다. 개인정보·원문이 없다.
//     GSI 없이 토큰을 신청으로 찾기 위한 것이다. 이 항목이 있어도 현재 세대가 아니면 거부된다.
//
// 판정 규칙:
//   - 확인(POST /beta/invite → inspectInvite)은 아무것도 쓰지 않는다.
//   - 소비(POST, consumeInvite)는 "현재 세대 해시 일치 AND 미소비 AND 만료 전 AND 승인 상태"를 조건으로 거는 조건부 UpdateItem 한 번이다.
//     동시에 두 요청이 와도 한 번만 성공한다.
//   - 만료는 판정 시각 + δ(EXPIRY_GRACE_SECONDS) 기준이다. 판정 시각 + δ >= tokenExpiresAt이면 거부한다(경계 포함).
//     δ는 판정 뒤 DB 커밋까지의 지연을 덮는다. 미확정 값이므로 P1 실측 전까지 B-M01·B-M02 활성화를 막는다.
//   - 재발급은 이 모듈에 없다. Owner 전용 operator.mjs(Owner 컨텍스트 필요)로 옮겼다. 소비된 초대는 재발급하지 않는다(Owner 결정 2026-12-14).
//
// 범위 밖: 이메일이 같다는 이유로 기존 계정과 자동 결합하지 않는다. 소비 결과의 email은 가입 흐름이 판단할 때 쓰는 값일 뿐이다.
import {
  APPLICATION_STATUS, SIGNUP_STATE, SIGNUP_TICKET_TTL_SECONDS, applicationPk, createTable, expiryLimit, isLive, isRetentionExpired, nowSeconds,
  normalizeEmail, retentionCondition, signupTicketPk, tokenLookupPk, verifyNoRetryClient,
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
    if (!isLive(now(), app.tokenExpiresAt)) return { ok: false, reason: "expired" };
    return { ok: true, app };
  }

  /**
   * 발급. 승인된 신청에만 최초 1회 발급한다.
   * 반환 token은 이 반환값으로만 나간다. 저장되는 것은 해시다.
   */
  async function issueInvite({ email, applicationId }) {
    if (!(await verifyNoRetryClient(client))) return { ok: false, reason: "client_unverified" };
    const pk = applicationPk(normalizeEmail(email));
    // 사전 검사 시각. 쓰기 시각(writeAt)은 쓰기 직전에 따로 읽어 조건에 넣는다(사전 검사 뒤 경쟁 창을 막는다).
    const checkAt = now();
    const app = await table.get(pk);
    if (!app) return { ok: false, reason: "not_found" };
    if (app.status !== APPLICATION_STATUS.APPROVED) return { ok: false, reason: "not_approved" };
    // 90일 보관 상한(RPL-464 m01): 넘었으면 쓰지 않고 거부한다.
    if (isRetentionExpired(app, checkAt)) return { ok: false, reason: "expired" };
    if (app.currentTokenHash !== undefined) return { ok: false, reason: "already_issued" };
    // 세대 결합(D475 A): 호출자가 넘긴 신청 세대와 지금 읽은 세대가 다르면 발급하지 않는다. 넘기지 않으면 읽은 세대를 쓴다.
    if (applicationId !== undefined && app.applicationId !== applicationId) return { ok: false, reason: "replaced" };
    const generation = applicationId ?? app.applicationId;

    const { token, tokenHash } = issueInviteToken(tokenOptions);
    const ts = now();
    const expiresAt = ts + ttlSeconds;
    // 조회 항목과 신청 토큰 갱신을 한 트랜잭션으로 쓴다. 그 사이에 삭제가 끼면 둘 다 쓰이지 않는다(고아 조회 항목 방지, D475 MAJOR-1).
    const writeAt = now();
    const retention = retentionCondition(writeAt);
    const issued = await table.putAndUpdateIf({
      put: { pk: tokenLookupPk(tokenHash), applicationPk: pk, createdAt: ts, ttl: expiresAt },
      pk,
      // 보존 상한 조건(writeAt 기준)이 걸린 쓰기이므로 충돌 재시도를 하지 않는다(R8-m01). 충돌은 오류로 돌아온다.
      maxAttempts: 1,
      // 읽었던 신청 ID와 정확히 같을 때만 발급한다. 읽은 뒤 삭제되고 같은 이메일로 새 신청이 승인되었어도, 옛 신청의 발급은 새 신청에 적용되지 않는다(D475 MAJOR-1 잔여).
      // 90일 상한도 쓰기 조건에 든다(RPL-464 m01). 사전 검사를 통과해도 쓰기 시점에 넘었으면 발급되지 않는다.
      condition: `#status = :approved AND #applicationId = :aid AND attribute_not_exists(#currentTokenHash) AND ${retention.condition}`,
      update: "SET #currentTokenHash = :h, #tokenExpiresAt = :exp, #inviteGen = :gen, #issuedAt = :ts, #updatedAt = :ts",
      names: {
        "#status": "status",
        "#applicationId": "applicationId",
        "#currentTokenHash": "currentTokenHash",
        "#tokenExpiresAt": "tokenExpiresAt",
        "#inviteGen": "inviteGen",
        "#issuedAt": "issuedAt",
        "#updatedAt": "updatedAt",
        ...retention.names,
      },
      values: { ":approved": APPLICATION_STATUS.APPROVED, ":aid": generation, ":h": tokenHash, ":exp": expiresAt, ":gen": 1, ":ts": ts, ...retention.values },
    });
    if (issued) return { ok: true, token, expiresAt, inviteGen: 1 };
    const after = await table.get(pk);
    if (!after) return { ok: false, reason: "not_found" };
    if (after.status !== APPLICATION_STATUS.APPROVED) return { ok: false, reason: "not_approved" };
    if (isRetentionExpired(after, now())) return { ok: false, reason: "expired" };
    return { ok: false, reason: "already_issued" };
  }

  /** 확인(POST /beta/invite용). 상태를 바꾸지 않는다. 유효하면 화면에 보일 최소 정보만 돌려준다. */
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
    // 첫 쓰기 전에 클라이언트의 SDK 재시도가 꺼져 있는지 확인한다(fail-closed). 확인 실패면 아무것도 쓰지 않는다.
    if (!(await verifyNoRetryClient(client))) return { ok: false, reason: "client_unverified" };
    const r = await resolveToken(token);
    if (!r.ok) return { ok: false, reason: r.reason };
    const { app } = r;
    // 소비와 같은 조건부 갱신에서 가입 티켓을 함께 건다(신청 상태: consumed → signup_pending).
    // 티켓은 초대 토큰과 별개의 랜덤 값이며, 저장은 해시만 한다.
    const ticket = issueInviteToken(tokenOptions);
    // 기준 시각: 소비 직전에 서버 시각을 다시 읽는다(resolveToken 시점과 다를 수 있다). 만료됐으면 아무것도 쓰기 전에 거절한다.
    // 조건 "tokenExpiresAt > 판정 시각 + δ"로 DB가 만료를 판정한다.
    const at = now();
    if (!isLive(at, app.tokenExpiresAt)) return { ok: false, reason: "expired" };
    const ticketExpiresAt = at + SIGNUP_TICKET_TTL_SECONDS;
    // 가입 티켓 연결 항목과 신청 소비를 한 트랜잭션으로 쓴다. 그 사이 삭제가 끼어도 티켓 항목만 남는 일이 없다(D475-M01).
    const consumed = await table.putAndUpdateIf({
      put: { pk: signupTicketPk(ticket.tokenHash), applicationPk: app.pk, createdAt: at, ttl: ticketExpiresAt },
      pk: app.pk,
      condition: "#status = :approved AND #applicationId = :aid AND #currentTokenHash = :h AND #tokenExpiresAt = :exp AND #tokenExpiresAt > :limit AND attribute_not_exists(#consumedAt)",
      update: "SET #consumedAt = :ts, #updatedAt = :ts, #signupState = :pending, #signupTicketHash = :th, #signupTicketExpiresAt = :texp",
      names: {
        "#applicationId": "applicationId",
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
        ":aid": app.applicationId,
        ":approved": APPLICATION_STATUS.APPROVED,
        ":h": app.currentTokenHash,
        ":exp": app.tokenExpiresAt,
        ":limit": expiryLimit(at),
        ":ts": at,
        ":pending": SIGNUP_STATE.PENDING,
        ":th": ticket.tokenHash,
        ":texp": ticketExpiresAt,
      },
    });
    if (consumed) {
      return { ok: true, applicationId: app.applicationId, email: app.email, name: app.name, signupTicket: ticket.token, signupTicketExpiresAt: ticketExpiresAt };
    }
    const after = await table.get(app.pk);
    if (after?.consumedAt !== undefined) return { ok: false, reason: "consumed" };
    if (!isLive(now(), after?.tokenExpiresAt ?? 0)) return { ok: false, reason: "expired" };
    return { ok: false, reason: "replaced" };
  }

  /**
   * reserveSignup 확정 뒤 Identity가 돌려준 세대를 신청 항목에 남긴다(계약 origin/main §3.11.7 499행: 응답 세대가 정본).
   * 신청 ID·현재 가입 티켓 해시·signup_pending이 그대로일 때만 쓴다. 조건이 맞지 않거나 쓰지 못하면 false다.
   */
  async function recordReservedGeneration({ email, applicationId, ticketHash, generation }) {
    if (!(await verifyNoRetryClient(client))) return false;
    if (!Number.isInteger(generation) || generation < 1) return false;
    return table.updateIf({
      pk: applicationPk(normalizeEmail(email)),
      condition: "#applicationId = :aid AND #signupTicketHash = :th AND #signupState = :pending",
      update: "SET #signupGeneration = :g",
      names: {
        "#applicationId": "applicationId",
        "#signupTicketHash": "signupTicketHash",
        "#signupState": "signupState",
        "#signupGeneration": "signupGeneration",
      },
      values: { ":aid": applicationId, ":th": ticketHash, ":pending": SIGNUP_STATE.PENDING, ":g": generation },
    });
  }

  return { issueInvite, inspectInvite, consumeInvite, recordReservedGeneration };
}
