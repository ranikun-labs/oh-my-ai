// 운영자 Lambda 진입점 (RPL-464, Owner 결정 2026-12-15: AWS IAM 직접 호출).
//
// 경계(MUST):
//   - 이 파일은 운영자 Lambda 하나에만 연결한다. Function URL·API Gateway 공개 경로를 연결하지 않는다.
//   - 인증 근거는 IAM Invoke 권한 그 자체다. payload의 isOwner·role·accountId·approvalRef 같은 값은 인증으로 보지 않는다(무시한다).
//   - 공개 경로 모듈(http-handlers, application-store, invite-store, signup-store, public-response, signup-gate)은 이 파일을 import하지 않는다(정적 시험).
//   - createOwnerContext는 운영 코드에서 이 파일만 부른다(정적 시험). 요청마다 새 컨텍스트를 만든다.
//   - 호출 주체 ARN은 Lambda context로 얻을 수 없다. 감사 근거는 CloudTrail의 Invoke 기록과 이 로그의 requestId를 맞춰 확보한다.
//   - 로그에는 요청 ID·동작·결과 사유만 남긴다. 이메일·토큰 원문·티켓은 남기지 않는다.
//
// 동작: list, approve, reject, reissue, delete-request. 모든 동작은 Owner 컨텍스트 아래에서 operator·application-store의 기존 경계를 쓴다.
import { APPLICATION_STATUS, BetaInputError, applicationPk, isPendingExpired, nowSeconds, normalizeEmail, sendRecordPk, signupTicketPk, tokenLookupPk, createTable, validateText, classifyCancellation } from "./common.mjs";

// 트랜잭션 취소 중 일시 충돌(조건 실패 없음)인지. 이 경우에만 호출자 루프가 다시 읽고 재시도한다.
const isTransactionConflict = (err) =>
  err?.name === "TransactionCanceledException" && Array.isArray(err.CancellationReasons) && classifyCancellation(err.CancellationReasons) === "conflict";
import { createApplicationStore } from "./application-store.mjs";
import { createOperator } from "./operator.mjs";
import { createOwnerContext } from "./owner-context.mjs";

export const OPERATOR_ACTIONS = Object.freeze(["list", "approve", "reject", "reissue", "delete-request", "resend-invite"]);
const LIST_PAGE_LIMIT = 20; // 스캔 페이지 상한(안전 상한). 넘으면 truncated로 알린다.
const STATUS_FILTER = new Set([APPLICATION_STATUS.PENDING, APPLICATION_STATUS.APPROVED, APPLICATION_STATUS.REJECTED]);
const DELETE_APPLICATION_ID_MAX_LENGTH = 128; // 신청 ID는 base64url 43자다. 여유를 두고 상한을 건다.
const DELETE_MAX_ATTEMPTS = 3; // 삭제 조건 충돌 시 다시 읽어 재시도하는 상한(무한 재시도 금지).

export function createOperatorEntry({ client, commands, tableName, identityPort, now = nowSeconds, logger = console, inviteSendFlow }) {
  if (!client || !commands || typeof tableName !== "string" || tableName === "") throw new BetaInputError("운영자 진입점 저장소 주입이 없다");
  const apps = createApplicationStore({ client, commands, tableName, now });
  const operator = createOperator({ client, commands, tableName, identityPort, now });
  const table = createTable({ client, commands, tableName });

  // 감사 로그: 고정된 필드만 쓴다. 이메일·토큰·티켓 원문은 인자로도 받지 않는다.
  function audit(requestId, action, outcome, reason) {
    // 동작 값은 허용 목록에 있을 때만 남긴다. 입력받은 원문 값은 로그에 쓰지 않는다(고정값 unknown_action).
    const loggedAction = OPERATOR_ACTIONS.includes(action) ? action : "unknown_action";
    logger.log(JSON.stringify({ component: "beta-operator", requestId, action: loggedAction, outcome, reason: reason ?? null, at: now() }));
  }

  async function listApplications(status) {
    if (typeof commands.ScanCommand !== "function") throw new Error("ScanCommand 주입이 없다");
    const names = { "#pk": "pk" };
    const values = { ":p": "BetaApplication#" };
    let filter = "begins_with(#pk, :p)";
    if (status !== undefined) {
      names["#status"] = "status";
      values[":s"] = status;
      filter += " AND #status = :s";
    }
    const items = [];
    let startKey;
    for (let page = 0; page < LIST_PAGE_LIMIT; page += 1) {
      const input = { TableName: tableName, FilterExpression: filter, ExpressionAttributeNames: names, ExpressionAttributeValues: values };
      if (startKey !== undefined) input.ExclusiveStartKey = startKey;
      const out = await client.send(new commands.ScanCommand(input));
      for (const it of out.Items ?? []) {
        // 개인정보(이름·이메일·소개)는 목록에 싣지 않는다. 운영자는 신청 ID와 상태로 확인한다.
        // 만료된 대기 신청은 expired로 보인다(논리 만료). 저장 상태는 바꾸지 않는다.
        // 승인 신청은 발송 상태를 함께 보인다(발송 기록은 신청 ID로 읽는다). 실패·불명은 실패로 보인다(성공처럼 보이지 않는다).
        const sendState = it.status === APPLICATION_STATUS.APPROVED ? ((await table.get(sendRecordPk(it.applicationId)))?.status ?? "none") : undefined;
        items.push({ applicationId: it.applicationId, status: isPendingExpired(it, now()) ? "expired" : it.status, createdAt: it.createdAt, decidedAt: it.decidedAt, ...(sendState !== undefined ? { sendState } : {}) });
      }
      if (out.LastEvaluatedKey === undefined) return { items, truncated: false };
      startKey = out.LastEvaluatedKey;
    }
    return { items, truncated: true };
  }

  // 삭제 트랜잭션 항목을 만든다. 신청 항목은 applicationId뿐 아니라 읽은 토큰 해시·가입 티켓 해시까지 정확히 같을 때만 지운다.
  // 값이 없었으면 "없음"을 확인한다. 재발급이 끼어들면 해시가 바뀌어 조건이 어긋나고, 트랜잭션 전체가 취소된다.
  function buildDeleteItems(pk, id, tokenHashes, signupHashes, currentRec) {
    // 사용하지 않는 ExpressionAttributeNames는 DynamoDB가 거부하므로, 조건에 실제로 쓰는 이름만 넣는다.
    const names = { "#applicationId": "applicationId" };
    const values = { ":id": id };
    const conds = ["#applicationId = :id"];
    if (currentRec.currentTokenHash !== undefined) {
      names["#currentTokenHash"] = "currentTokenHash";
      conds.push("#currentTokenHash = :cth");
      values[":cth"] = currentRec.currentTokenHash;
    } else {
      names["#currentTokenHash"] = "currentTokenHash";
      conds.push("attribute_not_exists(#currentTokenHash)");
    }
    if (currentRec.signupTicketHash !== undefined) {
      names["#signupTicketHash"] = "signupTicketHash";
      conds.push("#signupTicketHash = :sth");
      values[":sth"] = currentRec.signupTicketHash;
    } else {
      names["#signupTicketHash"] = "signupTicketHash";
      conds.push("attribute_not_exists(#signupTicketHash)");
    }
    const items = [{ Delete: { TableName: tableName, Key: { pk }, ConditionExpression: conds.join(" AND "), ExpressionAttributeNames: names, ExpressionAttributeValues: values } }];
    // 연결 항목은 같은 신청 포인터(applicationPk)를 가질 때만 지운다. 항목이 없으면 지울 것도 없다(attribute_not_exists).
    // 이번 요청 안에서 읽은 모든 해시(재시도 중 바뀐 옛 해시 포함)의 항목을 지운다. 과거 세대 정리는 범위 밖이다.
    const linkedScope = () => ({
      ConditionExpression: "attribute_not_exists(#applicationPk) OR #applicationPk = :appPk",
      ExpressionAttributeNames: { "#applicationPk": "applicationPk" },
      ExpressionAttributeValues: { ":appPk": pk },
    });
    for (const h of tokenHashes) items.push({ Delete: { TableName: tableName, Key: { pk: tokenLookupPk(h) }, ...linkedScope() } });
    for (const h of signupHashes) items.push({ Delete: { TableName: tableName, Key: { pk: signupTicketPk(h) }, ...linkedScope() } });
    // 발송 기록은 신청 ID 기준이다. 이번 삭제의 신청 ID(id)와 같은 기록만 지운다(옛 신청 기록은 건드리지 않는다).
    items.push({ Delete: { TableName: tableName, Key: { pk: sendRecordPk(id) }, ...linkedScope() } });
    return items;
  }

  // 삭제는 applicationId가 현재 신청과 같을 때만 한다. 신청 ID는 신청마다 새로 뽑으므로 옛 재시도가 새 신청을 지울 수 없다.
  // 신청 항목의 조건부 삭제와 연결 항목·발송 기록 삭제를 한 트랜잭션으로 묶는다. 조건이 맞지 않으면 아무것도 지우지 않는다.
  // 조건 충돌(재발급 등 동시 변경)이면 신청을 다시 읽어 현재 연결 항목으로 재시도한다(상한 DELETE_MAX_ATTEMPTS).
  async function deleteApplication({ email, applicationId }) {
    const normalized = normalizeEmail(email);
    const id = validateText(applicationId, { field: "신청 ID", max: DELETE_APPLICATION_ID_MAX_LENGTH, required: true });
    const pk = applicationPk(normalized);
    const tokenHashes = new Set();
    const signupHashes = new Set();
    for (let attempt = 1; attempt <= DELETE_MAX_ATTEMPTS; attempt += 1) {
      const rec = await table.get(pk);
      if (!rec) return { deleted: false, reason: "not_found" };
      if (rec.applicationId !== id) return { deleted: false, reason: "mismatch" };
      if (rec.currentTokenHash !== undefined) tokenHashes.add(rec.currentTokenHash);
      if (rec.signupTicketHash !== undefined) signupHashes.add(rec.signupTicketHash);
      const items = buildDeleteItems(pk, id, tokenHashes, signupHashes, rec);
      // 전체 예산은 이 루프의 DELETE_MAX_ATTEMPTS 하나다. 트랜잭션은 한 번만 보낸다(중첩 재시도로 9회가 되지 않게 함, Dm01).
      let result;
      try {
        result = await table.transactWrite(items, { maxAttempts: 1 });
      } catch (err) {
        if (isTransactionConflict(err)) continue;
        throw err;
      }
      if (result.applied) return { deleted: true };
      // 조건 실패: 이 시도에서는 아무것도 쓰이지 않았다. 다음 시도는 다시 읽은 현재 상태로 한다.
    }
    // 상한까지 계속 어긋났다. 신청이 사라졌거나 다른 신청으로 바뀌었는지 먼저 구분하고, 같은 신청이면 충돌로 알린다.
    const after = await table.get(pk);
    if (!after) return { deleted: false, reason: "not_found" };
    if (after.applicationId !== id) return { deleted: false, reason: "mismatch" };
    return { deleted: false, reason: "conflict" };
  }

  async function run(owner, action, event) {
    switch (action) {
      case "list": {
        if (event.status !== undefined && !STATUS_FILTER.has(event.status)) return { ok: false, reason: "invalid_status" };
        return { ok: true, ...(await listApplications(event.status)) };
      }
      case "approve":
      case "reject": {
        const decision = action === "approve" ? APPLICATION_STATUS.APPROVED : APPLICATION_STATUS.REJECTED;
        // 신청 ID 결합(D475-R8-M01): 옛 신청 ID로 온 승인·거절이 같은 이메일의 새 신청을 결정하지 못하게 한다. 신청 ID는 필수다.
        if (typeof event.applicationId !== "string" || event.applicationId === "") return { ok: false, reason: "application_id_required" };
        const r = await apps.decideApplication({
          owner, email: event.email, decision, decisionRef: event.decisionRef, applicationId: event.applicationId,
        });
        if (r.reason === "not_found") return { ok: false, reason: "not_found" };
        if (r.reason === "mismatch") return { ok: false, reason: "mismatch" };
        if (r.changed) return { ok: true, changed: true, status: r.status };
        // 상태가 다르거나, 상태는 같아도 결정 근거가 다르면 충돌이다(멱등 성공이 아니다). sameDecision은 근거까지 같을 때만 true다.
        if (r.status !== decision || r.sameDecision !== true) return { ok: false, reason: "already_decided", status: r.status };
        // 같은 결정·같은 근거의 재요청은 멱등 성공이다.
        return { ok: true, changed: false, status: r.status };
      }
      case "reissue": {
        const r = await operator.reissueInvite(owner, { email: event.email });
        if (!r.ok) return { ok: false, reason: r.reason, applied: r.applied };
        // 재발급 토큰은 이 응답으로만 나간다(로그에는 쓰지 않는다). 운영 절차에서 전달 후 폐기한다.
        return { ok: true, token: r.token, expiresAt: r.expiresAt, inviteGen: r.inviteGen };
      }
      case "resend-invite": {
        if (typeof inviteSendFlow?.resendFailedInvite !== "function") return { ok: false, reason: "not_configured" };
        const r = await inviteSendFlow.resendFailedInvite({ email: event.email, applicationId: event.applicationId });
        if (r.status === "sent") return { ok: true, status: "sent", recorded: r.recorded !== false };
        // 실패·불명은 성공으로 보이지 않는다. 불명(send_unknown)은 자동 재발송하지 않고 사람이 확인하게 한다.
        if (r.status === "send_failed") return { ok: false, reason: "send_failed", sendState: "send_failed" };
        if (r.status === "send_unknown") return { ok: false, reason: "send_unknown", sendState: "send_unknown", message: "결과 불명, 수동 확인 필요" };
        if (r.status === "resend_rejected") return { ok: false, reason: "resend_rejected", detail: r.reason, ...(r.sendState ? { sendState: r.sendState } : {}) };
        return { ok: false, reason: r.status };
      }
      case "delete-request": {
        const r = await deleteApplication({ email: event.email, applicationId: event.applicationId });
        return { ok: true, ...r };
      }
      default:
        return { ok: false, reason: "unknown_action" };
    }
  }

  /**
   * Lambda 핸들러. event: { action, email?, decisionRef?, status? }.
   * payload의 다른 키(isOwner, role, accountId 등)는 읽지도 믿지도 않는다.
   */
  async function handle(event, context = {}) {
    const requestId = typeof context.awsRequestId === "string" && context.awsRequestId.length > 0 ? context.awsRequestId.slice(0, 100) : "unknown";
    const action = typeof event?.action === "string" ? event.action : "";
    if (!OPERATOR_ACTIONS.includes(action)) {
      audit(requestId, action, "rejected", "unknown_action");
      return { ok: false, reason: "unknown_action" };
    }
    const owner = createOwnerContext({ approvalRef: `lambda-request:${requestId}`.slice(0, 200) });
    try {
      const result = await run(owner, action, event ?? {});
      // ok:true여도 reason이 있으면 적용되지 않은 결과다(예: 삭제 not_found·mismatch·conflict). 성공("ok")과 구분해 사유를 남긴다.
      const reason = typeof result.reason === "string" ? result.reason : null;
      const outcome = !result.ok ? "rejected" : reason === null ? "ok" : "not_applied";
      audit(requestId, action, outcome, reason);
      return result;
    } catch (err) {
      const reason = err instanceof BetaInputError ? "invalid_input" : "internal_error";
      audit(requestId, action, "error", reason);
      return { ok: false, reason };
    }
  }

  return { handle };
}
