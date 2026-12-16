// 연결 해제 (RPL-448 2단계). 계약 §10.2.a S4·S5, §10.2 (h) 해제 식별, §10.2.b 해제 Handoff.
// 이 파일은 해제 "처리"(키 매핑 → 해제 시각 :d 확정 → 동의 마커 → Family 폐기 → 완료 판정)만 맡는다.
// 해제 시작·소비 HTTP 경로는 disconnect-flow.mjs가 맡는다. 기능은 기본 OFF다(P1–P4 활성화 차단 전제).
//
// 불변식(fail-closed):
//   - completed는 Family 폐기를 증명했을 때만 낸다. 증명은 강한 일관성 열거로 범위 안 grant가 모두 폐기됐음을 확인하는 것이다.
//     열거 경로가 없으면(또는 증명이 안 되면) incomplete다. 현재 운영 주입에는 열거 경로가 없어 completed가 나오지 않는다(P3 차단).
//   - 해제 식별: (accountId, clientId, disconnectKey) → 레코드 1개. 최초 확정은 attribute_not_exists로 한 번만 일어난다.
//     경쟁에서 진 쪽은 ConsistentRead로 기존 레코드를 다시 읽어 그 disconnectId·:d를 쓴다. 읽을 수 없으면 거부한다.
//   - 재시도는 저장된 :d를 기준으로 consentedAt <= :d 인 grant만 폐기한다. 재동의로 생긴 새 Family(consentedAt > :d)는 보존한다.
import { randomUUID } from "node:crypto";
import { StorageUnavailableError, sha256Hex } from "./dynamo-adapter.mjs";
import { CONSENT_DISCONNECT_SKEW_SECONDS } from "./consent-store.mjs";

export const DISCONNECT_OP_PREFIX = "DisconnectOp#";
const MAX_ROUNDS = 3; // 열거→폐기 라운드 상한. 라운드마다 새로 생긴 범위 안 grant만 더 폐기한다.

const isNumber = (v) => typeof v === "number" && Number.isFinite(v);
const failed = (reason) => ({ ok: false, reason });

/** 해제 식별 키. (accountId, clientId, disconnectKey)의 해시다. 원문 disconnectKey는 키에 넣지 않는다. */
export function disconnectOpKey(accountId, clientId, disconnectKey) {
  return `${DISCONNECT_OP_PREFIX}${sha256Hex(JSON.stringify([accountId, clientId, disconnectKey]))}`;
}

/**
 * Family 폐기(범위: consentedAt <= disconnectedAt).
 * @param {object} deps
 * @param {(args: {accountId: string, clientId: string}) => Promise<{complete: boolean, grants?: Array<{grantId: string, consentedAt?: number}>, reason?: string}>} deps.enumerate
 *   강한 일관성 열거. complete=true는 "이 계정·클라이언트의 grant를 빠짐없이 나열했다"는 증명이다. 증명할 수 없으면 complete=false다.
 * @param {(grantId: string, scope: {accountId: string, clientId: string, disconnectedAt: number}) => Promise<unknown>} deps.revokeGrant 논리 폐기(주입)
 * @param {(grantId: string) => Promise<boolean>} deps.confirmRevoked 폐기 표식 재확인(주입, ConsistentRead)
 */
export function createFamilyRevoke({ enumerate, revokeGrant, confirmRevoked }) {
  if (typeof enumerate !== "function" || typeof revokeGrant !== "function" || typeof confirmRevoked !== "function") {
    throw new Error("Family 폐기 주입이 불완전하다");
  }
  return async function familyRevoke({ accountId, clientId, disconnectedAt, disconnectId, disconnectKey }) {
    if (!isNumber(disconnectedAt)) return failed("no_disconnected_at");
    // 해제 요청 키(해제 매핑 키 DisconnectOp#…)는 재시도 표식이 요청을 특정하는 식별값이다(O472-02 (a)). 표식 기록 때 검사한다.
    const done = new Set();
    for (let round = 0; round < MAX_ROUNDS; round += 1) {
      let e;
      try {
        e = await enumerate({ accountId, clientId });
      } catch {
        return failed("enumerate_failed");
      }
      if (!e || e.complete !== true || !Array.isArray(e.grants)) return failed(e?.reason ?? "enumeration_unproven");
      const absentIds = [];
      const targets = [];
      for (const g of e.grants) {
        if (typeof g?.grantId !== "string" || g.grantId === "" || done.has(g.grantId)) continue;
        if (g.absent === true) { absentIds.push(g.grantId); continue; } // 부재 후보: 폐기하지 않고 재확인만 한다
        if (isNumber(g.consentedAt) && g.consentedAt > disconnectedAt) continue; // 해제 이후 재동의로 생긴 Family는 보존
        targets.push(g.grantId);
      }
      // 부재 확인(ConsistentRead). 항목이 있으면 revoked여야 하고, 조회 오류는 실패다(부재를 추정하지 않는다).
      for (const grantId of absentIds) {
        try {
          if ((await confirmRevoked(grantId)) !== true) return failed("absent_unconfirmed");
        } catch {
          return failed("confirm_failed");
        }
        done.add(grantId);
      }
      if (targets.length === 0) return { ok: true }; // 범위 안 grant가 모두 이전 라운드에서 폐기·확인됐다
      for (const grantId of targets) {
        try {
          // 폐기 범위를 함께 넘긴다. 직접 폐기와 재시도 표식이 같은 범위 조건을 쓴다(O472-02).
          // 식별자(disconnectId·disconnectKey)를 함께 넘겨 재시도 표식이 해제 요청을 특정하게 한다(O472-02).
          await revokeGrant(grantId, { accountId, clientId, disconnectedAt, disconnectId, disconnectKey });
        } catch {
          return failed("revoke_failed");
        }
        try {
          if ((await confirmRevoked(grantId)) !== true) return failed("partial_unconfirmed");
        } catch {
          return failed("confirm_failed");
        }
        done.add(grantId);
      }
    }
    return failed("rounds_exhausted");
  };
}

/**
 * 해제 처리 서비스.
 * @param {object} deps
 * @param {object} deps.consent createConsentStore 결과(disconnect 마커)
 * @param {Function} deps.familyRevoke createFamilyRevoke 결과
 * @param {{client: object, commands: object, tableName: string}} deps.store 해제 기록 저장소(토큰 테이블)
 */
export function createDisconnectService({ consent, familyRevoke, store, now = () => Math.floor(Date.now() / 1000), newId = () => randomUUID() }) {
  if (!consent || typeof consent.disconnect !== "function") throw new Error("동의 저장소 주입이 없다");
  if (typeof familyRevoke !== "function") throw new Error("Family 폐기 주입이 없다");
  if (!store?.client || typeof store.client.send !== "function" || typeof store.tableName !== "string" || store.tableName === "") {
    throw new Error("해제 기록 저장소 주입이 없다");
  }
  const { client, commands, tableName } = store;

  /** 키 매핑을 확정하거나 기존 것을 읽는다. 읽을 수 없으면 던진다(처음 보는 키인지 판별 불가 → 거부). */
  async function mapping(accountId, clientId, disconnectKey) {
    const pk = disconnectOpKey(accountId, clientId, disconnectKey);
    try {
      await client.send(new commands.PutCommand({
        TableName: tableName,
        Item: { pk, disconnectId: newId(), d: now(), accountId, clientId, status: "incomplete" },
        ConditionExpression: "attribute_not_exists(#pk)",
        ExpressionAttributeNames: { "#pk": "pk" },
      }));
    } catch (err) {
      if (err?.name !== "ConditionalCheckFailedException") throw new StorageUnavailableError(err);
    }
    let out;
    try {
      out = await client.send(new commands.GetCommand({ TableName: tableName, Key: { pk }, ConsistentRead: true }));
    } catch (err) {
      throw new StorageUnavailableError(err);
    }
    const rec = out?.Item;
    if (!rec || typeof rec.disconnectId !== "string" || !isNumber(rec.d)) throw new StorageUnavailableError(new Error("해제 매핑을 읽을 수 없다"));
    return { pk, rec };
  }

  async function markCompleted(pk) {
    try {
      await client.send(new commands.UpdateCommand({
        TableName: tableName,
        Key: { pk },
        UpdateExpression: "SET #status = :completed",
        ConditionExpression: "#status = :incomplete",
        ExpressionAttributeNames: { "#status": "status" },
        ExpressionAttributeValues: { ":completed": "completed", ":incomplete": "incomplete" },
      }));
    } catch (err) {
      if (err?.name === "ConditionalCheckFailedException") return; // 이미 completed
      throw new StorageUnavailableError(err);
    }
  }

  return {
    /**
     * @param {{accountId: string, clientId: string, disconnectKey: string}} input 핸드오프 consume 결과(서버 값만)
     * @returns {Promise<{status: "completed"|"incomplete", disconnectId: string}>}
     */
    async consume({ accountId, clientId, disconnectKey }) {
      const { pk, rec } = await mapping(accountId, clientId, disconnectKey);
      if (rec.status === "completed") return { status: "completed", disconnectId: rec.disconnectId };
      // 마커와 폐기는 저장된 :d를 쓴다. 재시도가 새 시각으로 범위를 넓히지 않게 한다.
      let marker;
      try {
        marker = await consent.disconnect({ accountId, clientId, disconnectedAt: rec.d, disconnectId: rec.disconnectId });
      } catch {
        return { status: "incomplete", disconnectId: rec.disconnectId };
      }
      if (!marker || marker.markerOk !== true) return { status: "incomplete", disconnectId: rec.disconnectId };
      let r;
      try {
        // 폐기 범위는 마커와 같은 :d(= 해제 시각 + O-2)다. 마커·봉인·범위가 같은 값을 써야 경계가 어긋나지 않는다(MAJOR-1).
        r = await familyRevoke({ accountId, clientId, disconnectedAt: rec.d + CONSENT_DISCONNECT_SKEW_SECONDS, disconnectId: rec.disconnectId, disconnectKey: pk });
      } catch {
        return { status: "incomplete", disconnectId: rec.disconnectId };
      }
      if (r?.ok !== true) return { status: "incomplete", disconnectId: rec.disconnectId };
      await markCompleted(pk);
      return { status: "completed", disconnectId: rec.disconnectId };
    },
  };
}
