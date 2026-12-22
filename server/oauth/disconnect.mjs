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
 * @param {(args: {accountId: string, clientId: string}) => Promise<{complete: boolean, grants?: Array<{grantId: string, consentedAt?: number, absent?: boolean, undated?: boolean}>, reason?: string}>} deps.enumerate
 *   강한 일관성 열거. complete=true는 "이 계정·클라이언트의 grant를 빠짐없이 나열했다"는 증명이다. 증명할 수 없으면 complete=false다.
 *   undated=true는 동의 시각이 없는 옛 Grant다. 해제 대상으로 보고, 그 Grant에만 시각 없는 폐기 조건(includeUndated)을 쓴다(계약 §17.2.c).
 * @param {(grantId: string, scope: {accountId: string, clientId: string, disconnectedAt: number, includeUndated?: boolean}) => Promise<unknown>} deps.revokeGrant 논리 폐기(주입)
 * @param {(grantId: string) => Promise<boolean>} deps.confirmRevoked 폐기 표식 재확인(주입, ConsistentRead)
 * @param {(args: {accountId: string, clientId: string}) => Promise<string[]>} [deps.listLostGrants] 동의 기록이 사라진 해제의 폐기 대상(createLostConsentGrantLister). 완료 근거가 아니다.
 */
export function createFamilyRevoke({ enumerate, revokeGrant, confirmRevoked, listLostGrants }) {
  if (typeof enumerate !== "function" || typeof revokeGrant !== "function" || typeof confirmRevoked !== "function") {
    throw new Error("Family 폐기 주입이 불완전하다");
  }
  // 이력에는 동의 시각이 없으므로 시각 없는 옛 Grant도 폐기하는 조건을 쓴다(includeUndated). 하나가 범위 밖이거나 실패해도 나머지를 계속한다. 저장 실패의 재시도 표식(RevokeRetry)은 revokeGrant가 남긴다.
  async function revokeLost({ accountId, clientId, ...scope }) {
    let ids;
    try {
      ids = await listLostGrants({ accountId, clientId });
    } catch {
      return; // 일부만 추려 폐기하지 않는다
    }
    for (const grantId of ids) {
      try { await revokeGrant(grantId, { accountId, clientId, ...scope, includeUndated: true }); } catch { /* 결과는 어차피 미완료다 */ }
    }
  }
  // verifyOnly=true면 범위 안 grant를 폐기하지 않고 폐기 확인(confirmRevoked)만 한다. 이미 completed인 해제를 다시 검사할 때 쓴다.
  return async function familyRevoke({ accountId, clientId, disconnectedAt, disconnectId, disconnectKey, verifyOnly = false }) {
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
      if (!e || e.complete !== true || !Array.isArray(e.grants)) {
        // 동의 기록이 사라진 계정(RPL-619): 이력에 남은 이전 Grant를 같은 조건부 폐기(계정·클라이언트·consentedAt <= :d)로 처리한다.
        // 모두 폐기해도 결과는 항상 미완료다. 호출자는 해제 표시 저장을 확인한 뒤에만 여기에 온다.
        if (!verifyOnly && listLostGrants) await revokeLost({ accountId, clientId, disconnectedAt, disconnectId, disconnectKey });
        return failed(e?.reason ?? "enumeration_unproven");
      }
      const absentIds = [];
      const targets = [];
      const undated = new Set();
      const newer = []; // 이 해제 범위 밖(:d 이후 재동의)의 grant. 폐기하지 않는다. 살아 있는지만 본다(MINOR-A).
      for (const g of e.grants) {
        if (typeof g?.grantId !== "string" || g.grantId === "" || done.has(g.grantId)) continue;
        if (g.absent === true) { absentIds.push(g.grantId); continue; } // 부재 후보: 폐기하지 않고 재확인만 한다
        if (isNumber(g.consentedAt) && g.consentedAt > disconnectedAt) { newer.push(g.grantId); continue; } // 해제 이후 재동의로 생긴 Family는 보존
        if (g.undated === true) undated.add(g.grantId);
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
      if (targets.length === 0) {
        // 범위 안 grant가 모두 이전 라운드에서 폐기·확인됐다. 범위 밖(:d 이후) grant가 아직 살아 있으면 알린다.
        // 호출자는 이때 "완료"를 표시하면 안 된다. 사용자가 보는 "해제 완료"는 그 시점에 연결이 남아 있지 않다는 뜻이어야 한다(MINOR-A).
        // 조회 실패는 살아 있는 것으로 본다(fail-closed).
        for (const grantId of newer) {
          let revokedNow = false;
          try { revokedNow = (await confirmRevoked(grantId)) === true; } catch { revokedNow = false; }
          if (!revokedNow) return { ok: true, newerLive: true };
        }
        return { ok: true };
      }
      if (verifyOnly) {
        // 확인 전용: 폐기하지 않는다. 범위 안 grant 중 폐기 확인이 안 되는 것이 있으면 완료가 아니다.
        for (const grantId of targets) {
          try {
            if ((await confirmRevoked(grantId)) !== true) return failed("partial_unconfirmed");
          } catch {
            return failed("confirm_failed");
          }
          done.add(grantId);
        }
        continue;
      }
      for (const grantId of targets) {
        try {
          // 폐기 범위를 함께 넘긴다. 직접 폐기와 재시도 표식이 같은 범위 조건을 쓴다(O472-02).
          // 식별자(disconnectId·disconnectKey)를 함께 넘겨 재시도 표식이 해제 요청을 특정하게 한다(O472-02).
          await revokeGrant(grantId, { accountId, clientId, disconnectedAt, disconnectId, disconnectKey, ...(undated.has(grantId) ? { includeUndated: true } : {}) });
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
      if (rec.status === "completed") {
        // 이미 completed여도 지금 이 계정·클라이언트에 :d 이후 새 연결이 살아 있으면 "완료"를 다시 내보내지 않는다(MINOR-A).
        // 응답 유실 뒤 재연결이 있었던 경우다. 폐기는 하지 않고 확인만 한다. 확인이 안 되면 fail-closed로 incomplete다.
        let chk;
        try {
          chk = await familyRevoke({ accountId, clientId, disconnectedAt: rec.d + CONSENT_DISCONNECT_SKEW_SECONDS, disconnectId: rec.disconnectId, disconnectKey: pk, verifyOnly: true });
        } catch {
          return { status: "incomplete", disconnectId: rec.disconnectId };
        }
        if (chk?.ok !== true) return { status: "incomplete", disconnectId: rec.disconnectId };
        if (chk.newerLive === true) return { status: "incomplete", disconnectId: rec.disconnectId, newerConnection: true };
        return { status: "completed", disconnectId: rec.disconnectId };
      }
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
      // 이 해제 범위(:d 이하)는 모두 폐기됐다. 그래도 :d 이후 새 연결이 남아 있으면 "완료"가 아니다(MINOR-A).
      // 매핑은 completed로 두지 않는다(같은 키 재시도가 다시 확인하게 한다). 새로 해제하려면 새 disconnectKey가 필요하다.
      if (r.newerLive === true) return { status: "incomplete", disconnectId: rec.disconnectId, newerConnection: true };
      await markCompleted(pk);
      return { status: "completed", disconnectId: rec.disconnectId };
    },
  };
}
