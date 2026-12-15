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
import { APPLICATION_STATUS, BetaInputError, applicationPk, nowSeconds, normalizeEmail, sendRecordPk, signupTicketPk, tokenLookupPk, createTable } from "./common.mjs";
import { createApplicationStore } from "./application-store.mjs";
import { createOperator } from "./operator.mjs";
import { createOwnerContext } from "./owner-context.mjs";

export const OPERATOR_ACTIONS = Object.freeze(["list", "approve", "reject", "reissue", "delete-request"]);
const LIST_PAGE_LIMIT = 20; // 스캔 페이지 상한(안전 상한). 넘으면 truncated로 알린다.
const STATUS_FILTER = new Set([APPLICATION_STATUS.PENDING, APPLICATION_STATUS.APPROVED, APPLICATION_STATUS.REJECTED]);

export function createOperatorEntry({ client, commands, tableName, identityPort, now = nowSeconds, logger = console }) {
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
        items.push({ applicationId: it.applicationId, status: it.status, createdAt: it.createdAt, decidedAt: it.decidedAt });
      }
      if (out.LastEvaluatedKey === undefined) return { items, truncated: false };
      startKey = out.LastEvaluatedKey;
    }
    return { items, truncated: true };
  }

  async function deleteApplication(email) {
    const normalized = normalizeEmail(email);
    const pk = applicationPk(normalized);
    const rec = await table.get(pk);
    if (!rec) return { deleted: false, reason: "not_found" };
    // 연결 항목을 먼저 지우고 신청 항목을 마지막에 지운다. 중간에 실패하면 신청이 남아 재요청으로 끝낼 수 있다.
    if (rec.currentTokenHash !== undefined) await table.deleteItem(tokenLookupPk(rec.currentTokenHash));
    if (rec.signupTicketHash !== undefined) await table.deleteItem(signupTicketPk(rec.signupTicketHash));
    await table.deleteItem(sendRecordPk(normalized));
    await table.deleteItem(pk);
    return { deleted: true };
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
        const r = await apps.decideApplication({ owner, email: event.email, decision, decisionRef: event.decisionRef });
        if (r.reason === "not_found") return { ok: false, reason: "not_found" };
        if (!r.changed && r.status !== decision) return { ok: false, reason: "already_decided", status: r.status };
        // 같은 결정의 재요청(changed false, status 같음)은 멱등 성공이다.
        return { ok: true, changed: r.changed, status: r.status };
      }
      case "reissue": {
        const r = await operator.reissueInvite(owner, { email: event.email });
        if (!r.ok) return { ok: false, reason: r.reason, applied: r.applied };
        // 재발급 토큰은 이 응답으로만 나간다(로그에는 쓰지 않는다). 운영 절차에서 전달 후 폐기한다.
        return { ok: true, token: r.token, expiresAt: r.expiresAt, inviteGen: r.inviteGen };
      }
      case "delete-request": {
        const r = await deleteApplication(event.email);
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
      audit(requestId, action, result.ok ? "ok" : "rejected", result.ok ? null : result.reason);
      return result;
    } catch (err) {
      const reason = err instanceof BetaInputError ? "invalid_input" : "internal_error";
      audit(requestId, action, "error", reason);
      return { ok: false, reason };
    }
  }

  return { handle };
}
