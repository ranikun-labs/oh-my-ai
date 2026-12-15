// 연결 해제 소비 (RPL-448 2단계, YOU-CORE). disconnect 핸드오프를 소비하고 해제를 진행한다.
// 응답은 {status: "completed" | "incomplete", disconnectId}다.
//
// 불변식(fail-closed):
//   - completed는 동의 해제 표식과 Family 폐기가 모두 성공했을 때만 낸다. 그 밖의 모든 경로는 incomplete다.
//   - 해제 작업 기록(DisconnectOp)은 disconnectKey당 하나다. 같은 disconnectKey로 다시 와도 같은 disconnectId를 돌려준다(조건부 쓰기).
//   - completed 표시는 조건부 쓰기(status = incomplete)로 한 번만 바꾼다. 이 쓰기가 실패하면 completed를 돌려주지 않고 503이다.
//   - 소비된 핸드오프를 다시 쓰는 재시도는 start부터 다시 한다(계약 §10.2.b). 이 모듈은 새 핸드오프만 받는다.
//
// Family 폐기(familyRevoke)는 호출자가 주입한다. 기존 모듈에는 accountId+clientId로 grant를 찾는 경로가 없다
// (grantId-index만 있다). 그 경로는 인덱스 결정이 필요하므로 이 모듈은 만들지 않는다. 주입이 없으면 항상 incomplete다.
import { randomUUID } from "node:crypto";
import { StorageUnavailableError, sha256Hex } from "./dynamo-adapter.mjs";

const DENIED = Object.freeze({ ok: false, status: 403, error: "disconnect_denied" });

/**
 * @param {object} deps
 * @param {{consume: Function}} deps.handoff createDisconnectHandoffConsumer 결과(identity-bridge.mjs)
 * @param {{disconnect: Function}} deps.consent createConsentStore 결과(consent-store.mjs)
 * @param {(args: {accountId: string, clientId: string}) => Promise<{ok: boolean}>} [deps.familyRevoke] Family 폐기(주입)
 * @param {{client: object, commands: object, tableName: string}} deps.store 해제 작업 기록 저장소(토큰 테이블)
 * @param {() => number} [deps.now]
 * @param {() => string} [deps.newId] disconnectId 생성(테스트용 주입)
 */
export function createDisconnectService({ handoff, consent, familyRevoke, store, now = () => Math.floor(Date.now() / 1000), newId = () => randomUUID() }) {
  if (!handoff || typeof handoff.consume !== "function") throw new Error("disconnect 핸드오프 소비자 주입이 없다");
  if (!consent || typeof consent.disconnect !== "function") throw new Error("동의 저장소 주입이 없다");
  if (!store?.client || typeof store.client.send !== "function" || typeof store.tableName !== "string" || store.tableName === "") {
    throw new Error("해제 작업 기록 저장소 주입이 없다");
  }
  const { client, commands, tableName } = store;
  const opKey = (disconnectKey) => `DisconnectOp#${sha256Hex(disconnectKey)}`;

  /** disconnectKey당 기록 하나를 조건부로 만든다. 이미 있으면 그 기록을 돌려준다. */
  async function ensureRecord({ disconnectKey, accountId, clientId }) {
    const pk = opKey(disconnectKey);
    try {
      await client.send(new commands.PutCommand({
        TableName: tableName,
        Item: { pk, disconnectId: newId(), accountId, clientId, status: "incomplete", createdAt: now() },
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
    if (!rec || typeof rec.disconnectId !== "string") throw new StorageUnavailableError(new Error("disconnect record missing"));
    // 같은 disconnectKey가 다른 계정·클라이언트에 묶여 있으면 거부한다.
    if (rec.accountId !== accountId || rec.clientId !== clientId) return null;
    return rec;
  }

  /** 기록을 completed로 바꾼다. 조건(status = incomplete)이 맞을 때만 한다. 실패는 던진다(completed를 돌려주지 않는다). */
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
      if (err?.name === "ConditionalCheckFailedException") return; // 이미 completed면 멱등 성공
      throw new StorageUnavailableError(err);
    }
  }

  async function runSteps({ accountId, clientId }) {
    // 1) 동의 해제 표식. 실패하면 Family 폐기를 시도하지 않는다.
    let marker;
    try {
      marker = await consent.disconnect({ accountId, clientId, disconnectedAt: now() });
    } catch {
      return false;
    }
    if (!marker || marker.markerOk !== true) return false;
    // 2) Family 폐기(주입). 없으면 completed를 만들 수 없다.
    if (typeof familyRevoke !== "function") return false;
    try {
      const r = await familyRevoke({ accountId, clientId });
      return r?.ok === true;
    } catch {
      return false;
    }
  }

  return {
    /**
     * @param {{nonce: string, bindingHash: string, clientId: string}} input
     * @returns {Promise<{ok: true, status: "completed"|"incomplete", disconnectId: string} | {ok: false, status: 403, error: string}>}
     */
    async consume({ nonce, bindingHash, clientId }) {
      const h = await handoff.consume({ nonce, bindingHash, clientId });
      if (!h?.ok) return DENIED;
      const rec = await ensureRecord({ disconnectKey: h.disconnectKey, accountId: h.accountId, clientId: h.clientId });
      if (rec === null) return DENIED;
      const pk = opKey(h.disconnectKey);
      if (rec.status === "completed") return { ok: true, status: "completed", disconnectId: rec.disconnectId };
      const done = await runSteps({ accountId: h.accountId, clientId: h.clientId });
      if (!done) return { ok: true, status: "incomplete", disconnectId: rec.disconnectId };
      await markCompleted(pk);
      return { ok: true, status: "completed", disconnectId: rec.disconnectId };
    },
  };
}
