// 로그인 핸드오프 2단계 (RPL-447 G1, 계약 platform-v2-auth-contract.md §10.2 G1 2단계, 발효본 4427d5c).
// 1단계(handoff-store.consume, 조건부 UpdateItem ALL_NEW)가 성공한 뒤, 이 모듈이 TransactWriteItems 하나로 다음을 원자적으로 쓴다.
//   - interaction(Interaction#uid, oauth-state 테이블): handoffConsumedAt 부재 조건과 쓰기, accountId 두 분기(부재면 고정, 있으면 정확 일치),
//     동의 결합값(consentRef·consentedAt·consentVersion)을 고정해 S3 결합 검사로 넘긴다(§17.2.c).
//   - AuthTx(consent 테이블): 에폭이 시작 시점과 같을 때만 통과하고, 같은 쓰기에서 종료(closedAt)한다(c).
//     세대가 아직 고정되지 않았으면 같은 쓰기에서 boundRef·boundAt·boundVersion을 고정한다.
//   - ClientEpoch: 시작 시점 에폭과 같을 때만 통과한다(세대 기준 a).
//   - Consent#: 고정된 세대(AuthTx.bound*)가 있으면 셋 모두 같을 때만 통과한다.
//     행이 없으면 새 consentVersion과 consentRef(핸드오프 nonce 해시, §10.2.a (f)·(i))·consentedAt(핸드오프 값)으로 만든다(b).
//     행이 있으면 재동의로 보고 새 consentVersion·consentRef·consentedAt과 에폭 +1을 같은 쓰기에서 적용한다(b, 세대 전환).
// 세대 값은 OAuth 서버 기록에서만 읽는다. 핸드오프와 호출자가 준 값은 권위가 아니다.
// 실패는 모두 같은 거부(Step2RejectedError)다. 어떤 행도 바뀌지 않는다(한 TransactWrite). 저장소 장애는 StorageUnavailableError(503)다.
import { consentKey, authTxKey, clientEpochKey, newConsentVersion } from "./consent-store.mjs";
import { pkFor, StorageUnavailableError } from "./dynamo-adapter.mjs";

export class Step2RejectedError extends Error {
  constructor() {
    super("핸드오프 2단계를 완료할 수 없다");
    this.name = "Step2RejectedError";
  }
}

const isNum = (v) => typeof v === "number" && Number.isFinite(v);
const isStr = (v) => typeof v === "string" && v !== "";

/**
 * @param {object} options
 * @param {{send: Function}} options.client DynamoDB 문서 클라이언트(주입)
 * @param {{GetCommand: Function, TransactWriteCommand: Function}} options.commands 명령 클래스(주입)
 * @param {string} options.stateTable oauth-state 테이블(Interaction 행)
 * @param {string} options.consentTable 동의 테이블(AuthTx, ClientEpoch, Consent#)
 * @param {(uid: string) => string} [options.interactionKey] interaction 행의 pk. 기본은 oidc-provider 어댑터 키 Interaction#uid다.
 *   로그인 콜백이 읽는 행과 같은 키여야 한다(주입 계약). 다르면 2단계는 거부한다(행을 찾지 못한다).
 */
export function createHandoffStep2({ client, commands, stateTable, consentTable, interactionKey = (uid) => pkFor("Interaction", uid) }) {
  if (typeof interactionKey !== "function") throw new Error("interaction 키 함수가 없다");
  if (!client || typeof client.send !== "function") throw new Error("DynamoDB 클라이언트 주입이 없다");
  if (typeof stateTable !== "string" || stateTable === "" || typeof consentTable !== "string" || consentTable === "") throw new Error("테이블 이름이 없다");

  async function read(table, pk) {
    const out = await client.send(new commands.GetCommand({ TableName: table, Key: { pk }, ConsistentRead: true }));
    return out?.Item;
  }

  return {
    /**
     * @param {object} p
     * @param {string|undefined} p.cookieUid _interaction 쿠키의 uid(없으면 undefined)
     * @param {string} p.interactionUid 핸드오프 레코드의 interactionUid
     * @param {string} p.transactionId 인가 트랜잭션 식별자(서버 interaction의 cid)
     * @param {string} p.accountId 핸드오프 레코드의 accountId(1단계 ALL_NEW)
     * @param {string} p.clientId 핸드오프 레코드의 clientId
     * @param {number} p.consentedAt 핸드오프 레코드의 consentedAt(Core 서버 시계 값, 그대로 저장)
     * @param {string} p.consentRef 핸드오프의 nonce 해시(§10.2.a (f)·(i)). 핸드오프로 새로 기록한 동의의 consentRef다.
     * @param {string} p.resource 인가 요청의 resource(서버 interaction 파라미터). 새로 기록하는 동의의 범위다.
     * @param {string} p.scope 인가 요청의 scope(서버 interaction 파라미터).
     * @param {number} p.now OAuth 서버 시계(epoch 초)
     * @returns {Promise<{ok: true, accountId: string, consentRef: string, consentedAt: number, consentVersion: string, renewed: boolean}>}
     */
    async commit({ cookieUid, interactionUid, transactionId, accountId, clientId, consentedAt, consentRef, resource, scope, now }) {
      // 쿠키 없음·uid 불일치: 저장소를 건드리지 않는다.
      if (typeof cookieUid !== "string" || cookieUid === "" || cookieUid !== interactionUid) throw new Step2RejectedError();
      if (!isStr(interactionUid) || !isStr(accountId) || !isStr(clientId) || !isStr(consentRef) || !isStr(resource) || !isStr(scope)
          || !isNum(consentedAt) || !isNum(now)) {
        throw new Step2RejectedError();
      }

      let tx;
      let epoch;
      let consent;
      try {
        tx = await read(consentTable, authTxKey(transactionId));
        epoch = (await read(consentTable, clientEpochKey(clientId)))?.epoch;
        consent = await read(consentTable, consentKey(accountId, clientId));
      } catch (err) {
        if (err instanceof Error && /식별자|키/.test(err.message)) throw new Step2RejectedError();
        throw new StorageUnavailableError(err);
      }
      // AuthTx는 열려 있고 만료 전이어야 한다. 에폭이 시작 시점과 다르면 이 인가는 새 세대를 고정하지 않고 거부한다(세대 기준 a).
      if (!tx || !isNum(tx.startedAt) || tx.closedAt !== undefined || !isNum(tx.expiresAt) || tx.expiresAt <= now || !isNum(tx.epochAtStart)) {
        throw new Step2RejectedError();
      }
      const curEpoch = isNum(epoch) ? epoch : 0;
      if (curEpoch !== tx.epochAtStart) throw new Step2RejectedError();

      const epochCond = curEpoch === 0 ? "attribute_not_exists(#ep)" : "#ep = :e";
      const epochNames = { "#ep": "epoch" };
      const epochValues = curEpoch === 0 ? {} : { ":e": curEpoch };
      const ops = [];
      const pinned = typeof tx.boundVersion === "string";
      let bound;
      let renewed = false;

      // 세대 결정(§10.2 G1 (b)·계정 확정 경로).
      if (pinned) {
        // 계정 확정 경로: AuthTx가 세대 S(boundRef·boundAt·boundVersion)를 이미 고정했다. Consent#가 셋 모두 같을 때만 통과한다.
        if (!isStr(tx.boundRef) || !isNum(tx.boundAt) || !consent
          || consent.consentRef !== tx.boundRef || consent.consentedAt !== tx.boundAt || consent.consentVersion !== tx.boundVersion) {
          throw new Step2RejectedError();
        }
        bound = { consentRef: tx.boundRef, consentedAt: tx.boundAt, consentVersion: tx.boundVersion };
        ops.push({ ConditionCheck: {
          TableName: consentTable,
          Key: { pk: consentKey(accountId, clientId) },
          ConditionExpression: "#cr = :cr AND #ca = :ca AND #vt = :vt",
          ExpressionAttributeNames: { "#cr": "consentRef", "#ca": "consentedAt", "#vt": "consentVersion" },
          ExpressionAttributeValues: { ":cr": tx.boundRef, ":ca": tx.boundAt, ":vt": tx.boundVersion },
        } });
      } else if (!consent) {
        // (b) 행 부재: 새 128비트 세대, 핸드오프 nonce 해시(consentRef), 핸드오프 consentedAt으로 만든다.
        const consentVersion = newConsentVersion();
        bound = { consentRef, consentedAt, consentVersion };
        ops.push({ Put: {
          TableName: consentTable,
          Item: { pk: consentKey(accountId, clientId), accountId, clientId, resource, scope, consentRef, consentedAt, consentVersion },
          ConditionExpression: "attribute_not_exists(#pk)",
          ExpressionAttributeNames: { "#pk": "pk" },
        } });
      } else {
        // (b) 재동의: 기존 행이 있다. 계약 문장 그대로 새 세대와 에폭 +1을 같은 쓰기에서 적용한다(세대 전환 불변식).
        // 핸드오프는 Core 명시 동의 확정(G2)에서만 생기므로 consume 자체가 명시 동의다. 시작 시각 비교는 넣지 않는다.
        renewed = true;
        const consentVersion = newConsentVersion();
        bound = { consentRef, consentedAt, consentVersion };
        ops.push({ Update: {
          TableName: consentTable,
          Key: { pk: consentKey(accountId, clientId) },
          UpdateExpression: "SET #cr = :cr, #ca = :ca, #vt = :nv, #res = :res, #scp = :scp",
          ConditionExpression: "#vt = :ov",
          ExpressionAttributeNames: { "#cr": "consentRef", "#ca": "consentedAt", "#vt": "consentVersion", "#res": "resource", "#scp": "scope" },
          ExpressionAttributeValues: { ":cr": consentRef, ":ca": consentedAt, ":nv": consentVersion, ":ov": consent.consentVersion, ":res": resource, ":scp": scope },
        } });
        ops.push({ Update: {
          TableName: consentTable,
          Key: { pk: clientEpochKey(clientId) },
          UpdateExpression: "SET #ep = :next",
          ConditionExpression: epochCond,
          ExpressionAttributeNames: epochNames,
          ExpressionAttributeValues: { ":next": curEpoch + 1, ...epochValues },
        } });
      }
      // 세대 기준 (a): 에폭 확인. 재동의에서는 에폭을 올리는 Update가 같은 조건을 검사하므로 중복으로 넣지 않는다
      // (한 TransactWriteItems 안에서 같은 항목에 두 연산을 넣을 수 없다).
      if (!renewed) {
        ops.push({ ConditionCheck: {
          TableName: consentTable,
          Key: { pk: clientEpochKey(clientId) },
          ConditionExpression: epochCond,
          ExpressionAttributeNames: epochNames,
          ...(curEpoch === 0 ? {} : { ExpressionAttributeValues: epochValues }),
        } });
      }
      // interaction: 부재면 고정, 있으면 정확 일치. 이미 소비됐으면 거부(경합 재소비). 동의 결합값을 함께 고정한다.
      ops.push({ Update: {
        TableName: stateTable,
        Key: { pk: interactionKey(interactionUid) },
        UpdateExpression: "SET #hc = :now, #acc = :acct, #cr = :cr, #ca = :ca, #vt = :vt",
        ConditionExpression: "attribute_exists(#pk) AND attribute_not_exists(#hc) AND (attribute_not_exists(#acc) OR #acc = :acct)",
        ExpressionAttributeNames: { "#pk": "pk", "#hc": "handoffConsumedAt", "#acc": "accountId", "#cr": "consentRef", "#ca": "consentedAt", "#vt": "consentVersion" },
        ExpressionAttributeValues: { ":now": now, ":acct": accountId, ":cr": bound.consentRef, ":ca": bound.consentedAt, ":vt": bound.consentVersion },
      } });
      // (c) AuthTx 종료와 세대 고정. 이 쓰기가 성공해야 AS 세션을 만들 수 있다. 실패하면 새 /authorize로만 복구한다.
      const authTxUpdate = pinned
        ? { UpdateExpression: "SET #cl = :now", ConditionExpression: "attribute_exists(#pk) AND attribute_not_exists(#cl) AND #ex > :now",
          ExpressionAttributeNames: { "#pk": "pk", "#cl": "closedAt", "#ex": "expiresAt" }, ExpressionAttributeValues: { ":now": now } }
        : { UpdateExpression: "SET #cl = :now, #br = :br, #ba = :ba, #bv = :bv",
          ConditionExpression: "attribute_exists(#pk) AND attribute_not_exists(#cl) AND #ex > :now AND attribute_not_exists(#bv)",
          ExpressionAttributeNames: { "#pk": "pk", "#cl": "closedAt", "#ex": "expiresAt", "#br": "boundRef", "#ba": "boundAt", "#bv": "boundVersion" },
          ExpressionAttributeValues: { ":now": now, ":br": bound.consentRef, ":ba": bound.consentedAt, ":bv": bound.consentVersion } };
      ops.push({ Update: { TableName: consentTable, Key: { pk: authTxKey(transactionId) }, ...authTxUpdate } });

      try {
        await client.send(new commands.TransactWriteCommand({ TransactItems: ops }));
      } catch (err) {
        if (err?.name === "TransactionCanceledException" || err?.name === "ConditionalCheckFailedException") throw new Step2RejectedError();
        throw new StorageUnavailableError(err);
      }
      return { ok: true, accountId, consentRef: bound.consentRef, consentedAt: bound.consentedAt, consentVersion: bound.consentVersion, renewed };
    },
  };
}
