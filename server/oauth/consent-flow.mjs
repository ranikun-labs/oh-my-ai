// 동의 단계 (RPL-448 2단계, Owner 최종 결정). 동의의 진입점은 Identity다. 이 파일은 동의 화면을 만들지 않는다.
// 계약 §10.2.2: Identity가 명시 동의 화면을 띄우고 동의 기록을 쓴다. OAuth Lambda는 그 기록을 확인만 한다.
//
// provider가 consent 프롬프트를 내면(이미 로그인된 세션, 동의 필요) 다음 순서로 판정한다. 하나라도 실패하면 grant를 만들지 않는다.
//   1) 상호작용 쿠키(_interaction)의 uid가 경로 uid와 같아야 한다. 아니면 403, provider를 건드리지 않는다.
//   2) 계정 상태: ACTIVE이고 devAiAccess가 GRANTED여야 한다(judgeAccount).
//   3) 동의 기록이 요청의 accountId·clientId·resource·scope를 덮고, 해제되지 않았고, 8시간 재사용 상한 안이어야 한다(isValidConsent, forReuse).
//   4) 통과하면 요청된 scope·resource만 담은 Grant를 저장하고(백링크는 upsert에서 원자적 조건으로 붙는다) interactionFinished({consent:{grantId}}).
//   5) 기록이 없거나 어긋나면(새 권한, prompt=consent, 만료, 해제 후 재연결) 재동의다. 재동의 경로(OAUTH_RECONSENT_URL, https)가 있으면 그리로 보내고,
//      없으면 access_denied로 끝낸다(fail-closed).
// 로그인 성공이나 handoff의 consentedAt만으로는 허용하지 않는다. 판정은 동의 기록을 직접 읽어 한다.
// 승인 POST나 CSRF 토큰은 없다. 이 경로는 상태를 바꾸는 입력을 받지 않는다(동의 기록은 Identity만 쓴다).
import { RECONNECT_GUIDE } from "./user-guide.mjs";
import { readCookie, INTERACTION_COOKIE } from "./identity-bridge.mjs";
import { changedAfterStart, continuationTxId, isValidConsent } from "./consent-store.mjs";
import { normalizeScope } from "./scope-normalize.mjs";
import { judgeAccount } from "./account-policy.mjs";
import { DEFAULT_CLOCK_SKEW_SECONDS, grantConsentScope, issuanceKey, issuanceSnapshotScope, StorageUnavailableError } from "./dynamo-adapter.mjs";
import { DOCUMENT_SCOPES, withoutDocumentScopes } from "./document-scopes.mjs";

// 재개 트랜잭션에는 정규화된 scope가 있고 요청에는 앱이 보낸 순서 그대로 있다. 같은 집합이면 같은 요청이다.
const sameScope = (a, b) => a === b || (normalizeScope(a) !== null && normalizeScope(a) === normalizeScope(b));
const isNumber = (v) => typeof v === "number" && Number.isFinite(v);
const NO_STORE = { "content-type": "application/json", "cache-control": "no-store" };
const json = (statusCode, payload) => ({ statusCode, headers: NO_STORE, body: JSON.stringify(payload) });
const DENIED = () => json(403, { error: "consent_denied", guide: RECONNECT_GUIDE });
const UNAVAILABLE = () => ({ statusCode: 503, headers: { ...NO_STORE, "retry-after": "5" }, body: JSON.stringify({ error: "StorageUnavailable", error_description: "저장소가 일시적으로 응답하지 않는다. 잠시 후 다시 시도한다." }) });

/**
 * @param {object} deps
 * @param {object} deps.provider oidc-provider 인스턴스(service.provider)
 * @param {string} deps.base 상호작용 경로 기준(예: /oauth-consent). 앞에 /가 있고 끝에 /가 없다.
 * @param {{get: Function}} deps.consentStore createConsentStore 결과
 * @param {(accountId: string) => Promise<object|undefined|null>} deps.accountStatusOf 계정 상태 읽기(ConsistentRead)
 * @param {() => number} deps.now OAuth 시계(초)
 * @param {string|null} [deps.reconsentUrl] Identity 재동의 경로(https). 없으면 재동의 필요 시 access_denied로 끝낸다.
 * @param {number|null} [deps.documentScopesSince] 문서 권한 기준 시각(RPL-633, null이면 꺼짐)
 * @param {Function} [deps.loginStart] 로그인 시작(login-start.mjs). 없으면 로그인 프롬프트는 503이다.
 * @param {(accountId: string) => boolean} [deps.documentAccountAllowed] 문서 허브 허용 계정 판정(RPL-633). 기본은 아무도 허용하지 않는다.
 *   목록 밖 계정은 요청의 문서 권한을 뺀 범위로만 동의를 판정하고 Grant를 만든다. 그래서 동의 화면 없이 mcp:read 연결이 끝나고 문서 권한은 생기지 않는다.
 */
export function createConsentHandler({ provider, base, consentStore, accountStatusOf, now, reconsentUrl = null, loginStart = null, documentScopesSince = null, documentAccountAllowed = () => false }) {
  const docAllowed = (accountId) => { try { return documentAccountAllowed(accountId) === true; } catch { return false; } };
  // 스위치가 꺼져 있으면 범위를 건드리지 않는다(꺼짐 동작은 지금과 같다). 켜졌을 때만 목록 밖 계정의 문서 권한을 뺀다.
  const narrowScope = (accountId, s) => (documentScopesSince !== null && typeof s === "string" && !docAllowed(accountId) ? withoutDocumentScopes(s) : s);
  // 목록 밖 계정의 interaction 판정 때 무시할 문서 권한 항목을 뺀 누락 목록(prompt.details).
  const narrowMissing = (accountId, missing) => {
    if (documentScopesSince === null || docAllowed(accountId) || !missing) return missing;
    const out = { ...missing };
    if (Array.isArray(out.missingOIDCScope)) {
      const kept = out.missingOIDCScope.filter((s) => !DOCUMENT_SCOPES.includes(s));
      if (kept.length > 0) out.missingOIDCScope = kept; else delete out.missingOIDCScope;
    }
    if (out.missingResourceScopes) {
      const entries = Object.entries(out.missingResourceScopes)
        .map(([k, list]) => [k, Array.isArray(list) ? list.filter((s) => !DOCUMENT_SCOPES.includes(s)) : list])
        .filter(([, list]) => !Array.isArray(list) || list.length > 0);
      if (entries.length > 0) out.missingResourceScopes = Object.fromEntries(entries); else delete out.missingResourceScopes;
    }
    return out;
  };
  if (!provider || typeof base !== "string" || !base.startsWith("/") || base.endsWith("/")) throw new Error("동의 경로 설정이 없다");
  if (!consentStore || typeof consentStore.get !== "function") throw new Error("동의 저장소가 없다");
  if (typeof accountStatusOf !== "function") throw new Error("계정 상태 읽기 주입이 없다");

  return async function consentInteraction({ path, headers, invokeNode }) {
    const uid = path.slice(base.length + 1);
    if (uid === "" || uid.includes("/")) return json(404, { error: "not_found" });

    // 1) 쿠키와 경로 uid가 같아야 한다.
    const cookieUid = readCookie(headers, INTERACTION_COOKIE);
    if (typeof cookieUid !== "string" || cookieUid === "" || cookieUid !== uid) return DENIED();

    let details;
    try {
      details = (await invokeNode((req, res) => provider.interactionDetails(req, res))).value;
    } catch {
      return DENIED();
    }
    if (!details || details.uid !== uid) return DENIED();
    // 로그인 프롬프트(세션 없음): 로그인 시작으로 넘긴다(G3). 설정이 없으면 아래와 같이 503이다.
    if (details.prompt?.name === "login" && typeof loginStart === "function") return loginStart({ uid, details, headers });
    if (details.prompt?.name !== "consent") return json(503, { error: "LoginUnavailable", error_description: "동의 단계가 아니다." });
    const accountId = details.session?.accountId;
    const clientId = details.params?.client_id;
    // 요청 범위는 계정을 안 뒤에 좁힌다(목록 밖이면 문서 권한 제외). 아래 판정·Grant·tx 비교가 모두 같은 범위를 쓴다.
    const scope = narrowScope(accountId, details.params?.scope);
    const resource = details.params?.resource;
    // 인가 트랜잭션 식별자는 서버가 만든 cid다(D6). 없으면 이 요청을 식별할 수 없으니 거부한다.
    let transactionId = details.cid;
    if (typeof accountId !== "string" || accountId === "" || typeof clientId !== "string" || typeof scope !== "string" || typeof resource !== "string"
      || typeof transactionId !== "string" || transactionId === "") {
      return DENIED();
    }

    const at = now();
    let status;
    let record;
    let tx;
    try {
      status = await accountStatusOf(accountId);
      record = await consentStore.get({ accountId, clientId });
      tx = await consentStore.getAuthorizationTransaction(transactionId);
      // (ii) 재인증 뒤 재개: step2가 옛 트랜잭션을 닫으면서 연 재개 트랜잭션이 있으면 그것으로만 동의 단계를 진행한다.
      // 옛 트랜잭션은 이미 닫혀 있으므로 옛 키로는 code가 나오지 않는다(G1 (c)).
      const contId = typeof details.cid === "string" && details.cid !== "" ? continuationTxId(details.cid) : undefined;
      const cont = contId !== undefined ? await consentStore.getAuthorizationTransaction(contId) : undefined;
      if (cont !== undefined && cont.parentCid === details.cid) {
        transactionId = contId;
        tx = cont;
      }
    } catch (err) {
      if (err instanceof StorageUnavailableError) return UNAVAILABLE();
      throw err;
    }

    // 2) 계정 상태, 3) 동의 기록, 4) 트랜잭션. 하나라도 아니면 grant 없이 끝낸다.
    //    트랜잭션: 시작 기록이 있어야 하고(없으면 만료·미설정 → fail-closed), 아직 닫히지 않았어야 하며,
    //    동의는 이 트랜잭션이 시작되기 전에 기록된 것이어야 한다(consentedAt < 시작). 재동의 뒤 같은 트랜잭션은 열리지 않는다(D1·D7).
    const accountOk = judgeAccount(status, { at }).ok === true;
    // 미래 시각 기록은 시계 오차 허용폭을 넘으면 무효다(fail-closed). 시작 시각과의 순서 비교는 하지 않는다.
    const recordOk = record !== undefined && record !== null && isNumber(record.consentedAt) && typeof record.consentRef === "string"
      && record.consentedAt <= at + DEFAULT_CLOCK_SKEW_SECONDS;
    // 논리 만료(expiresAt)·닫힘·발급 여부를 함께 본다(R5-M02). TTL 삭제와 무관하게 만료된 트랜잭션은 열리지 않는다.
    const txOpen = tx !== undefined && tx.closedAt === undefined && tx.issuedAt === undefined && tx.expiresAt > at;
    // 적격성은 시간 비교가 아니라 버전으로 본다(R6). 고정 뒤에는 기록의 버전 토큰이 고정값과 정확히 같아야 한다.
    // 고정 전 적격성(시작 이후 변경 금지)은 고정 쓰기의 에폭 조건이 맡는다(pinAuthorizationBinding).
    const identityOk = recordOk && (tx?.bound !== undefined
      ? record.consentRef === tx.bound.consentRef && record.consentedAt === tx.bound.consentedAt && record.consentVersion === tx.bound.version
      : typeof record.consentVersion === "string" && record.consentVersion !== "");
    // RPL-447 B-PQ: 고정 전 AuthTx는 시작 뒤에 바뀐 동의로 발급하지 않는다(같은 계정 변경만 본다. 다른 계정은 이 행을 보지 않는다).
    // 재개 트랜잭션은 옛 트랜잭션이 남긴 동의 표식(parentCid)을 자기 쓰기로 본다.
    const changedSinceStart = tx?.bound === undefined && changedAfterStart(record, tx?.startedAtMs, tx?.parentCid ?? transactionId);
    // 재개 트랜잭션은 재인증된 계정·클라이언트·resource·scope에 묶인다. 다른 계정 세션이나 다른 요청 값으로는 열리지 않는다.
    const boundOk = tx?.parentCid === undefined || (tx.accountId === accountId && tx.clientId === clientId && tx.resource === resource && sameScope(narrowScope(accountId, tx.scope), scope));
    const consentOk = accountOk && txOpen && boundOk && identityOk && !changedSinceStart && isValidConsent(record, status, { now: at, accountId, clientId, resource, scope, forReuse: true, documentScopesSince });
    // access_denied는 검증된 redirect_uri와 원래 state로 돌아간다(D3). oidc-provider가 state를 싣는다.
    const accessDenied = async () => {
      const r = await invokeNode((req, res) => provider.interactionFinished(
        req, res, { error: "access_denied", error_description: "동의를 다시 받아야 한다" }, { mergeWithLastSubmission: false },
      ));
      return { statusCode: r.statusCode, headers: r.headers, cookies: r.cookies, body: "" };
    };
    const deny = async () => {
      // 발급 불가 상태를 원자적으로 닫는다(D7). 이미 닫혔으면(동시 요청 또는 재접근) 재동의 안내 없이 access_denied로 끝낸다.
      // 만료 판정 시각은 쓰기 직전에 새로 읽는다(R6-M02). 핸들러 시작 때의 at을 다시 쓰지 않는다.
      const { closed: justClosed } = await consentStore.closeAuthorizationTransaction({ transactionId }).catch((err) => {
        if (err instanceof StorageUnavailableError) return { closed: null };
        throw err;
      });
      if (justClosed === null) return UNAVAILABLE();
      // RC-2(a): 이 요청이 트랜잭션 종료를 확정했고 계정이 정상일 때만 재동의 303을 1회 보낸다(D1·N01).
      // 기록이 시작 뒤에 더 새것이어도 첫 판정은 건너뛰지 않는다. 반복은 원자 닫기가 막는다(닫힌 뒤 요청은 access_denied).
      if (justClosed && reconsentUrl && accountOk && tx !== undefined) {
        return { statusCode: 303, headers: { location: reconsentUrl, "cache-control": "no-store" }, cookies: [], body: "" };
      }
      return accessDenied();
    };
    if (!consentOk) return deny();

    // 5a) 첫 판정이면 동의 식별값을 트랜잭션에 고정한다(조건부 쓰기). 이미 고정됐으면 그 값과 같은지 다시 본다(R5-M01).
    //     고정값이 다르거나 트랜잭션이 그 사이 닫히거나 발급·만료됐으면 발급하지 않고 닫는다.
    let pinned = tx;
    try {
      if (tx.bound === undefined) {
        // 고정은 시작 때의 에폭과 현재 기록의 버전을 한 조건부 쓰기에서 확인한다(R6). 에폭이 없는 옛 기록이면 고정하지 않는다.
        if (!isNumber(tx.epochAtStart)) return deny();
        await consentStore.pinAuthorizationBinding({
          transactionId, accountId, clientId, consentRef: record.consentRef, consentedAt: record.consentedAt,
          version: record.consentVersion, epochAtStart: tx.epochAtStart, selfTxId: tx.parentCid ?? transactionId,
        });
        pinned = await consentStore.getAuthorizationTransaction(transactionId);
      }
    } catch (err) {
      if (err instanceof StorageUnavailableError) return UNAVAILABLE();
      throw err;
    }
    const sameBinding = pinned?.bound !== undefined && pinned.bound.consentRef === record.consentRef
      && pinned.bound.consentedAt === record.consentedAt && pinned.bound.version === record.consentVersion;
    if (!sameBinding || pinned.closedAt !== undefined || pinned.issuedAt !== undefined || !(pinned.expiresAt > now())) return deny();

    // 5b) 발급을 예약한다: TransactWriteItems로 Consent# 기록의 버전·식별값 ConditionCheck와 AuthTx 조건부 쓰기를 한 번에 한다(R6).
    //     여기서 쓰는 issuedAt은 예약이다. 실제 Grant 저장(6)이 끝나야 발급이 확정된다. 예약 뒤 저장이 실패하면 예약은 남고 Grant는 없다(fail-closed).
    let claimed;
    try {
      claimed = await consentStore.claimAuthorizationIssue({ transactionId, accountId, clientId, bound: pinned.bound });
    } catch (err) {
      if (err instanceof StorageUnavailableError) return UNAVAILABLE();
      throw err;
    }
    // O472-R15-M01: 발급 쓰기가 같은 고정 버전·에폭을 확인하도록 고정 값을 요청 스냅샷에 남긴다(AuthTx 고정과 같은 값).
    if (isNumber(tx.epochAtStart)) issuanceSnapshotScope.getStore()?.set(issuanceKey(accountId, clientId), { version: pinned.bound.version, epoch: tx.epochAtStart });
    if (!claimed.issued) {
      return accessDenied();
    }

    // 6) 요청된 scope·resource만 담은 grant. 라이브러리 동의 분기와 같은 방식으로 누락분(details)만 더한다.
    //    백링크(upsert)가 실패하면 save가 던진다. 백링크는 방금 검증한 consentRef·consentedAt과 기록이 같을 때만 연결된다(O472-M01).
    try {
      // 옛 세대 Grant(consentedAt이 고정된 동의와 다름)는 이어 쓰지 않는다. 새 Grant를 만들어 새 세대에 결합한다(계약 1163행 Family 구분).
      const existing = details.grantId ? await provider.Grant.find(details.grantId) : undefined;
      const gen = existing ? await provider.Grant.adapter.grantGeneration(details.grantId) : undefined;
      // 재사용은 저장된 세대가 고정된 동의(consentedAt과 consentVersion)와 같다고 증명될 때만 한다(M-01).
      const sameGeneration = gen !== undefined && gen !== null && gen.consentedAt === pinned.bound.consentedAt && gen.consentVersion === pinned.bound.version;
      const stale = existing !== undefined && !sameGeneration;
      const grant = !details.grantId || stale ? new provider.Grant({ accountId, clientId }) : existing;
      if (!grant || grant.accountId !== accountId || grant.clientId !== clientId) return DENIED();
      // 누락분은 prompt.details에 있다. 옛 세대 Grant를 버리고 새 Grant를 만들 때는 prompt.details가 옛 Grant 기준이라 요청 범위 전체를 더한다.
      const requested = { missingOIDCScope: String(scope).split(" "), missingResourceScopes: { [resource]: String(scope).split(" ") } };
      const missing = narrowMissing(accountId, stale ? { ...(details.prompt?.details ?? {}), ...requested } : details.prompt?.details ?? {});
      if (missing.missingOIDCScope) grant.addOIDCScope(missing.missingOIDCScope.join(" "));
      if (missing.missingOIDCClaims) grant.addOIDCClaims(missing.missingOIDCClaims);
      if (missing.missingResourceScopes) {
        for (const [indicator, list] of Object.entries(missing.missingResourceScopes)) grant.addResourceScope(indicator, list.join(" "));
      }
      // 목록 밖 계정이 요청한 문서 권한은 "거절"로 표시한다. 그러지 않으면 oidc-provider가 같은 요청을 다시 동의 단계로 돌린다(RPL-633).
      const deniedDocs = documentScopesSince === null || docAllowed(accountId) ? [] : DOCUMENT_SCOPES.filter((d) => String(details.params?.scope ?? "").split(/\s+/).includes(d));
      if (deniedDocs.length > 0) {
        grant.rejectOIDCScope(deniedDocs.join(" "));
        grant.rejectResourceScope(resource, deniedDocs.join(" "));
      }
      // 트랜잭션에 고정된 값으로 백링크 조건을 건다. 기록이 그 뒤 바뀌었으면 grant 쓰기 조건이 실패한다(R5-M01).
      // RPL-448 R7 MAJOR-02: 백링크는 예약한 인가 트랜잭션의 만료·닫힘·발급 상태와 고정된 버전을 같은 쓰기에서 다시 확인한다.
      const grantId = await grantConsentScope.run({ ...pinned.bound, transactionId }, () => grant.save());
      const r = await invokeNode((req, res) => provider.interactionFinished(
        req, res, { consent: { grantId } }, { mergeWithLastSubmission: false },
      ));
      return { statusCode: r.statusCode, headers: r.headers, cookies: r.cookies, body: "" };
    } catch (err) {
      if (err instanceof StorageUnavailableError) return UNAVAILABLE();
      // 계정 상태나 차단 시각 때문에 거부됐다. 다시 시도해도 풀리지 않으므로 장애로 알리지 않는다.
      // 트랜잭션은 이미 발급 예약돼 닫을 수 없으므로 재동의 303 대신 access_denied로 끝낸다. 새 /authorize에서 다시 동의한다.
      if (err?.code === "ACCOUNT_STATUS_REJECTED") return accessDenied();
      return json(503, { error: "ConsentUnavailable", error_description: "grant를 만들지 못했다. 잠시 후 다시 시도한다." });
    }
  };
}
