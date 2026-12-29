// 로그인 핸드오프 2단계 (RPL-447 G1, 계약 platform-v2-auth-contract.md §10.2 G1 2단계, 발효본 4427d5c).
// 1단계(handoff-store.consume, 조건부 UpdateItem ALL_NEW)가 성공한 뒤, 이 모듈이 TransactWriteItems 하나로 다음을 원자적으로 쓴다.
//   - interaction(Interaction#uid, oauth-state 테이블): handoffConsumedAt 부재 조건과 쓰기, accountId 두 분기(부재면 고정, 있으면 정확 일치),
//     동의 결합값(consentRef·consentedAt·consentVersion)을 고정해 S3 결합 검사로 넘긴다(§17.2.c).
//   - AuthTx(consent 테이블): 에폭이 시작 시점과 같을 때만 통과하고, 같은 쓰기에서 종료(closedAt)한다(c).
//     세대가 아직 고정되지 않았으면 같은 쓰기에서 boundRef·boundAt·boundVersion을 고정한다.
//   - ClientEpoch: 시작 시점 에폭과 같을 때만 통과한다(세대 기준 a). 사용자 범위 재동의는 에폭을 올리지 않는다(읽은 값 조건만).
//   - Consent#: 고정된 세대(AuthTx.bound*)가 있으면 셋 모두 같을 때만 통과한다.
//     행이 없으면 새 consentVersion과 consentRef(핸드오프 nonce 해시, §10.2.a (f)·(i))·consentedAt(핸드오프 값)으로 만든다(b).
//     행이 있고 재사용할 수 있으면(해제 없음, 8시간 안, mcpRevokedAfter보다 뒤, resource·scope 같음) 기존 세대에 고정하고 행을 바꾸지 않는다(A안, RPL-447 B-PQ).
//     행이 있고 재사용할 수 없으면 재동의로 보고 새 consentVersion·consentRef·consentedAt을 적용한다(b). 클라이언트 에폭은 올리지 않는다.
// 세대 값은 OAuth 서버 기록에서만 읽는다. 핸드오프와 호출자가 준 값은 권위가 아니다.
// 실패는 모두 같은 거부(Step2RejectedError)다. 어떤 행도 바뀌지 않는다(한 TransactWrite). 저장소 장애는 StorageUnavailableError(503)다.
import { continuationTxId, consentKey, authTxKey, clientEpochKey, newConsentVersion, consentTtl, CONSENT_FRESHNESS_SECONDS, CONSENT_REUSE_WINDOW_SECONDS, changedAfterStart, startedAtMsOf, CHANGED_AT_ATTR, clearConsentAbsence, withCarriedGrants } from "./consent-store.mjs";
import { afterSince, hasDocumentScope, withoutDocumentScopes } from "./document-scopes.mjs";
import { cancellationOf, conflictDelay, logGrantHistory, pkFor, readGrantHistory, StorageUnavailableError } from "./dynamo-adapter.mjs";

const STATE_CHANGED = Symbol("state-changed");
// 변경 표식의 자리. 앞선 읽기가 늦어져도 표식이 쓰기보다 앞서지 않도록, 전송 직전에 읽은 시각(ms)으로 바꾼다.
const SEND_TIME_MS = Symbol("send-time-ms");
function stampSendTime(ops, atMs) {
  for (const { Update } of ops) {
    const values = Update?.ExpressionAttributeValues;
    for (const k of Object.keys(values ?? {})) if (values[k] === SEND_TIME_MS) values[k] = atMs;
  }
}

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
 * @param {(accountId: string) => boolean} [options.documentAccountAllowed] 문서 허브 허용 계정 판정(RPL-633). 기본은 아무도 허용하지 않는다.
 *   목록 밖 계정은 동의 행과 인가 트랜잭션에 문서 권한을 뺀 범위만 쓴다. 상호작용 행의 scope 일치 조건은 요청 원문 그대로다.
 * @param {number|null} [options.documentScopesSince] 문서 권한 기준 시각(RPL-633). 켜져 있으면 그 앞의 문서 동의는 재사용하지 않고 이번 동의로 새로 적는다.
 * @param {() => string} options.syncState 시계 판독(clock-sync.mjs). "synced"일 때만 기록한다. 던지거나 다른 값이면 거부한다.
 */
export function createHandoffStep2({ client, commands, stateTable, consentTable, interactionKey = (uid) => pkFor("Interaction", uid), familyComplete, clock = () => Math.floor(Date.now() / 1000), nowMs = () => Date.now(), syncState, documentScopesSince = null, documentAccountAllowed = () => false }) {
  if (typeof interactionKey !== "function") throw new Error("interaction 키 함수가 없다");
  if (!client || typeof client.send !== "function") throw new Error("DynamoDB 클라이언트 주입이 없다");
  if (typeof stateTable !== "string" || stateTable === "" || typeof consentTable !== "string" || consentTable === "") throw new Error("테이블 이름이 없다");

  // 동의 기록도 동의 저장소·백링크와 같은 시계 판독을 거친다. 판독기가 없으면 만들지 않는다(fail-closed).
  if (typeof syncState !== "function") throw new Error("2단계에는 시계 판독기(syncState)가 필요하다");

  async function read(table, pk) {
    const out = await client.send(new commands.GetCommand({ TableName: table, Key: { pk }, ConsistentRead: true }));
    return out?.Item;
  }

  const api = {
    /** 시계 판독이 synced인지. 콜백은 핸드오프를 소비하기 전에 이 값을 본다. */
    clockReady() {
      try { return syncState() === "synced"; } catch { return false; }
    },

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
     * @param {number} [p.mcpRevokedAfter] 1단계가 읽은 계정의 MCP 차단 시각. 기존 동의가 이보다 뒤가 아니면 재사용하지 않고 새 동의로 바꾼다.
     * @param {number} p.now OAuth 서버 시계(epoch 초)
     * @returns {Promise<{ok: true, accountId: string, consentRef: string, consentedAt: number, consentVersion: string, renewed: boolean}>}
     */
    async commit(input) {
      // 새 동의 행을 만들 때 발급 이력이나 동의 행이 읽은 뒤에 바뀌었거나, 다른 트랜잭션과 겹치기만 했으면 제한된 횟수만 다시 한다(RPL-619).
      // 매번 전부 다시 읽고 시계도 다시 읽는다(신선도 70초, 에폭, 인가 거래 만료). 인가 거래·interaction 조건 실패는 다시 하지 않고 거부한다.
      for (let attempt = 1; attempt <= 3; attempt += 1) {
        const r = await api.commitOnce(attempt === 1 ? input : { ...input, now: clock() });
        if (r !== STATE_CHANGED) return r;
        await new Promise((resolve) => setTimeout(resolve, conflictDelay(attempt)));
      }
      throw new StorageUnavailableError(new Error("발급 이력이 계속 바뀐다"));
    },

    /** commit()의 한 번 시도. 직접 부르지 않는다. */
    async commitOnce({ cookieUid, interactionUid, transactionId, accountId, clientId, consentedAt, consentRef, resource, scope, mcpRevokedAfter, now }) {
      // 쿠키 없음·uid 불일치: 저장소를 건드리지 않는다.
      if (typeof cookieUid !== "string" || cookieUid === "" || cookieUid !== interactionUid) throw new Step2RejectedError();
      if (!isStr(interactionUid) || !isStr(accountId) || !isStr(clientId) || !isStr(consentRef) || !isStr(resource) || !isStr(scope)
          || !isNum(consentedAt) || !isNum(now)) {
        throw new Step2RejectedError();
      }

      // 두 scope를 이름으로 나눈다. requestScope는 상호작용 행과 맞춰 보는 원문이고, consentScope는 동의 행·재사용 비교·트랜잭션에 쓰는 값이다(목록 밖이면 문서 권한을 뺀다).
      const requestScope = scope;
      let allowedDocs = false;
      try { allowedDocs = documentAccountAllowed(accountId) === true; } catch { allowedDocs = false; }
      const consentScope = allowedDocs || documentScopesSince === null ? requestScope : withoutDocumentScopes(requestScope);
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
      // RPL-447 B-PQ: 고정 전이면 이 사용자의 동의가 인가 시작 뒤에 바뀌었을 때만 거부한다(다른 사용자의 변경은 보지 않는다).
      if (typeof tx.boundVersion !== "string" && consent !== undefined && changedAfterStart(consent, startedAtMsOf(tx), transactionId)) throw new Step2RejectedError();

      const epochCond = curEpoch === 0 ? "attribute_not_exists(#ep)" : "#ep = :e";
      const epochNames = { "#ep": "epoch" };
      const epochValues = curEpoch === 0 ? {} : { ":e": curEpoch };
      const ops = [];
      const pinned = typeof tx.boundVersion === "string";
      let bound;
      let renewed = false;
      let newRow = []; // 새 동의 행을 만들 때의 동의·이력 조건 위치

      // 동의 쓰기 조건(계약 §10.2 (f)·(f1)·(f2)·(f3), 동의 유효성 (k)). 행이 있거나 없거나 모두 같은 조건을 쓴다.
      // (f3) 신선도: 핸드오프 consentedAt이 now − 70초보다 새것이어야 한다. 이 판정과 쓰기 직전 JS 재검사(TransactWrite 직전)로 본다. 조건식으로는 쓰지 않는다(값끼리 비교).
      const lower = now - CONSENT_FRESHNESS_SECONDS;
      const changedAt = SEND_TIME_MS;
      if (!pinned && !(consentedAt > lower)) throw new Step2RejectedError();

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
        // 발급 이력이 있으면 이전 Grant가 남았을 수 있다. 그 목록을 새 동의가 이어받는다(RPL-619). Grant와 이력은 stateTable에 있다.
        const issued = await readGrantHistory({ client, commands, tableName: stateTable, accountId, clientId });
        const consentVersion = newConsentVersion();
        bound = { consentRef, consentedAt, consentVersion };
        // DEC-141: Consent 기록에는 PutItem을 주지 않는다. 행 부재 조건부 UpdateItem으로 만든다(같은 조건·같은 항목 집합).
        ops.push({ Update: withCarriedGrants({
          TableName: consentTable,
          Key: { pk: consentKey(accountId, clientId) },
          UpdateExpression: "SET #acc = :acc, #cid = :cid, #res = :res, #scp = :scp, #cr = :cr, #ca = :ca, #vt = :vt, #ttl = :ttl, #bt = :true, #chg = :now, #cby = :tx",
          ConditionExpression: "attribute_not_exists(#pk)",
          ExpressionAttributeNames: { "#pk": "pk", "#acc": "accountId", "#cid": "clientId", "#res": "resource", "#scp": "scope", "#cr": "consentRef", "#ca": "consentedAt", "#vt": "consentVersion", "#ttl": "ttl", "#bt": "backlinkTracked", "#chg": CHANGED_AT_ATTR, "#cby": "changedBy" },
          ExpressionAttributeValues: { ":acc": accountId, ":cid": clientId, ":res": resource, ":scp": consentScope, ":cr": consentRef, ":ca": consentedAt, ":vt": consentVersion, ":ttl": consentTtl(consentedAt), ":true": true, ":now": changedAt, ":tx": transactionId },
        }, issued.history) });
        ops.push({ ConditionCheck: issued.condition });
        newRow = [ops.length - 2, ops.length - 1];
      } else if (consent.disconnectedAt === undefined && isNum(consent.consentedAt) && consent.consentedAt > now - CONSENT_REUSE_WINDOW_SECONDS
        && consent.resource === resource && consent.scope === consentScope && isStr(consent.consentRef) && isStr(consent.consentVersion)
        && (mcpRevokedAfter === undefined || consent.consentedAt > mcpRevokedAfter)
        && (documentScopesSince === null || !hasDocumentScope(consentScope.split(" ")) || afterSince(consent.consentedAt, documentScopesSince))) {
        // (A안, RPL-447 B-PQ) 유효한 기존 동의가 있으면 재동의 쓰기와 세대 전환을 생략한다. 기존 Consent#의 세대에 그대로 고정한다.
        // 해제 마커가 없고, 재사용 창(8시간) 안이고, 계정의 MCP 차단 시각보다 뒤이고, resource·scope가 같을 때만이다. 행을 바꾸지 않으므로 다른 사용자에게 영향이 없다.
        bound = { consentRef: consent.consentRef, consentedAt: consent.consentedAt, consentVersion: consent.consentVersion };
        ops.push({ ConditionCheck: {
          TableName: consentTable,
          Key: { pk: consentKey(accountId, clientId) },
          ConditionExpression: "#cr = :cr AND #ca = :ca AND #vt = :vt AND attribute_not_exists(#dc)",
          ExpressionAttributeNames: { "#cr": "consentRef", "#ca": "consentedAt", "#vt": "consentVersion", "#dc": "disconnectedAt" },
          ExpressionAttributeValues: { ":cr": bound.consentRef, ":ca": bound.consentedAt, ":vt": bound.consentVersion },
        } });
      } else {
        // (b) 재동의: 기존 행이 있고 재사용할 수 없다. 새 세대를 적용한다. 클라이언트 에폭은 올리지 않는다(RPL-447 B-PQ).
        // 에폭을 올리면 같은 클라이언트의 다른 사용자 AuthTx가 전부 거부된다. 이 사용자의 세대는 Consent# 행의 consentVersion이 맡는다.
        // 핸드오프는 Core 명시 동의 확정(G2)에서만 생기므로 consume 자체가 명시 동의다. 시작 시각 비교는 넣지 않는다.
        renewed = true;
        // (f2)·S6: 해제 마커가 있으면 Family 폐기 확정(familyComplete)이 참일 때만 재동의한다. 확인기가 없거나 실패하면 거부한다.
        if (consent.disconnectedAt !== undefined) {
          if (typeof familyComplete !== "function") throw new Step2RejectedError();
          let done;
          try {
            done = await familyComplete({ accountId, clientId, disconnectedAt: consent.disconnectedAt });
          } catch {
            throw new Step2RejectedError(); // 확인 실패는 거부(fail-closed)
          }
          if (done !== true) throw new Step2RejectedError(); // 처리 중이면 거부
        }
        // (f1) 단조 증가: 기존 동의보다 오래된 핸드오프는 거부한다(예: 옛 핸드오프가 새 동의를 덮지 못한다).
        if (isNum(consent.consentedAt) && !(consent.consentedAt < consentedAt)) throw new Step2RejectedError();
        const consentVersion = newConsentVersion();
        bound = { consentRef, consentedAt, consentVersion };
        ops.push({ Update: clearConsentAbsence({
          TableName: consentTable,
          Key: { pk: consentKey(accountId, clientId) },
          UpdateExpression: "SET #cr = :cr, #ca = :ca, #vt = :nv, #res = :res, #scp = :scp, #ttl = :ttl, #bt = :true, #chg = :now, #cby = :tx",
          // 쓰기 조건: 세대(:ov), 단조 증가(f1), 해제 마커보다 새 값(f2). 신선도(f3)는 값끼리의 비교라 조건식으로 쓸 수 없어 위의 판정으로 둔다(record()와 같은 방식).
          ConditionExpression: "#vt = :ov AND (attribute_not_exists(#ca) OR #ca < :ca) AND (attribute_not_exists(#dc) OR #dc < :ca)",
          ExpressionAttributeNames: { "#cr": "consentRef", "#ca": "consentedAt", "#vt": "consentVersion", "#res": "resource", "#scp": "scope", "#ttl": "ttl", "#bt": "backlinkTracked", "#dc": "disconnectedAt", "#chg": CHANGED_AT_ATTR, "#cby": "changedBy" },
          ExpressionAttributeValues: { ":cr": consentRef, ":ca": consentedAt, ":nv": consentVersion, ":ov": consent.consentVersion, ":res": resource, ":scp": consentScope, ":ttl": consentTtl(consentedAt), ":true": true, ":now": changedAt, ":tx": transactionId },
        }) });
      }
      // 세대 기준 (a): 클라이언트 에폭이 시작 시점과 같은지만 본다. 사용자 범위 재동의는 에폭을 올리지 않으므로 항상 ConditionCheck로 넣는다.
      ops.push({ ConditionCheck: {
        TableName: consentTable,
        Key: { pk: clientEpochKey(clientId) },
        ConditionExpression: epochCond,
        ExpressionAttributeNames: epochNames,
        ...(curEpoch === 0 ? {} : { ExpressionAttributeValues: epochValues }),
      } });
      // interaction: 부재면 고정, 있으면 정확 일치. 이미 소비됐으면 거부(경합 재소비). 동의 결합값을 함께 고정한다.
      ops.push({ Update: {
        TableName: stateTable,
        Key: { pk: interactionKey(interactionUid) },
        UpdateExpression: "SET #hc = :now, #acc = :acct, #cr = :cr, #ca = :ca, #vt = :vt",
        // MINOR-B1: 이 행(운영 조립에서는 LoginInteraction#uid, 로그인 시작이 정규화 scope를 최상위 속성으로 저장)의 scope가
        // 이번 2단계가 근거로 삼은 scope와 정확히 같아야 한다. 다르거나 없으면 거부한다(fail-closed).
        ConditionExpression: "attribute_exists(#pk) AND attribute_not_exists(#hc) AND (attribute_not_exists(#acc) OR #acc = :acct) AND #sc = :scp",
        ExpressionAttributeNames: { "#pk": "pk", "#hc": "handoffConsumedAt", "#acc": "accountId", "#cr": "consentRef", "#ca": "consentedAt", "#vt": "consentVersion", "#sc": "scope" },
        ExpressionAttributeValues: { ":now": now, ":acct": accountId, ":cr": bound.consentRef, ":ca": bound.consentedAt, ":vt": bound.consentVersion, ":scp": scope },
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
      // (ii) 재인증 뒤 재개용 새 인가 트랜잭션. 같은 쓰기에서 옛 트랜잭션을 닫으므로 둘 중 하나만 반영되는 상태가 없다.
      // 새 트랜잭션은 같은 상호작용(uid)·재인증된 계정·클라이언트·resource·scope에 묶인다. 1회용(발급 기록 전까지)이며 수명은 옛 트랜잭션과 같다.
      // 동의 표식의 주인은 옛 트랜잭션(parentCid)이므로, 이 쓰기가 남긴 표식은 새 트랜잭션의 자기 쓰기로 본다.
      // 새 권한(PutItem)을 늘리지 않으려고 UpdateItem + attribute_not_exists로 쓴다(markAuthorizationStart와 같은 방식, DEC-141).
      // ttl은 물리 삭제 보조용이고, 논리 만료 판정은 expiresAt 조건으로 한다.
      ops.push({ Update: {
        TableName: consentTable,
        Key: { pk: authTxKey(continuationTxId(transactionId)) },
        UpdateExpression: "SET #st = :st, #sm = :sm, #ea = :ea, #ex = :ex, #ttl = :ttl, #pc = :pc, #lu = :lu, #ac = :ac, #cl = :cl, #rs = :rs, #sc = :sc",
        ConditionExpression: "attribute_not_exists(#pk)",
        ExpressionAttributeNames: { "#pk": "pk", "#st": "startedAt", "#sm": "startedAtMs", "#ea": "epochAtStart", "#ex": "expiresAt", "#ttl": "ttl", "#pc": "parentCid", "#lu": "loginUid", "#ac": "accountId", "#cl": "clientId", "#rs": "resource", "#sc": "scope" },
        ExpressionAttributeValues: { ":st": now, ":sm": changedAt, ":ea": curEpoch, ":ex": tx.expiresAt, ":ttl": tx.expiresAt, ":pc": transactionId, ":lu": interactionUid, ":ac": accountId, ":cl": clientId, ":rs": resource, ":sc": consentScope },
      } });

      // (f3) 쓰기 직전 재검사: 판정 때의 시각과 별도로 시계를 다시 읽어 신선도를 본다. 통과하지 못하면 쓰지 않는다(fail-closed).
      // 값끼리 비교라 조건식이 아니라 JS로 본다. 남는 창: 이 재검사와 DynamoDB 커밋 사이(짧은 지연).
      if (!pinned) {
        let at;
        try { at = clock(); } catch { throw new Step2RejectedError(); }
        if (!isNum(at) || !(consentedAt > at - CONSENT_FRESHNESS_SECONDS)) throw new Step2RejectedError();
      }
      // 전송 직전 시계 판독. synced가 아니면 아무것도 쓰지 않는다.
      if (!api.clockReady()) throw new Step2RejectedError();
      stampSendTime(ops, nowMs());
      try {
        await client.send(new commands.TransactWriteCommand({ TransactItems: ops }));
      } catch (err) {
        const { conditionFailedAt, onlyConflict, tooLarge } = cancellationOf(err);
        if (onlyConflict || (conditionFailedAt.length > 0 && conditionFailedAt.every((i) => newRow.includes(i)))) return STATE_CHANGED;
        if (tooLarge) {
          logGrantHistory("oauth_grant_history_too_large");
          throw new StorageUnavailableError(err);
        }
        if (err?.name === "TransactionCanceledException" || err?.name === "ConditionalCheckFailedException") throw new Step2RejectedError();
        throw new StorageUnavailableError(err);
      }
      return { ok: true, accountId, consentRef: bound.consentRef, consentedAt: bound.consentedAt, consentVersion: bound.consentVersion, renewed };
    },
  };
  return api;
}
