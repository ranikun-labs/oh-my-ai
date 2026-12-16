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
import { readCookie, INTERACTION_COOKIE } from "./identity-bridge.mjs";
import { authRequestKey, isValidConsent } from "./consent-store.mjs";
import { judgeAccount } from "./account-policy.mjs";
import { grantConsentScope, StorageUnavailableError } from "./dynamo-adapter.mjs";

const isNumber = (v) => typeof v === "number" && Number.isFinite(v);
const NO_STORE = { "content-type": "application/json", "cache-control": "no-store" };
const json = (statusCode, payload) => ({ statusCode, headers: NO_STORE, body: JSON.stringify(payload) });
const DENIED = () => json(403, { error: "consent_denied" });
const UNAVAILABLE = () => ({ statusCode: 503, headers: { ...NO_STORE, "retry-after": "5" }, body: JSON.stringify({ error: "StorageUnavailable", error_description: "저장소가 일시적으로 응답하지 않는다. 잠시 후 다시 시도한다." }) });

/**
 * @param {object} deps
 * @param {object} deps.provider oidc-provider 인스턴스(service.provider)
 * @param {string} deps.base 상호작용 경로 기준(예: /oauth-consent). 앞에 /가 있고 끝에 /가 없다.
 * @param {{get: Function}} deps.consentStore createConsentStore 결과
 * @param {(accountId: string) => Promise<object|undefined|null>} deps.accountStatusOf 계정 상태 읽기(ConsistentRead)
 * @param {() => number} deps.now OAuth 시계(초)
 * @param {string|null} [deps.reconsentUrl] Identity 재동의 경로(https). 없으면 재동의 필요 시 access_denied로 끝낸다.
 */
export function createConsentHandler({ provider, base, consentStore, accountStatusOf, now, reconsentUrl = null }) {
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
    if (details.prompt?.name !== "consent") return json(503, { error: "LoginUnavailable", error_description: "동의 단계가 아니다." });
    const accountId = details.session?.accountId;
    const clientId = details.params?.client_id;
    const scope = details.params?.scope;
    const resource = details.params?.resource;
    if (typeof accountId !== "string" || accountId === "" || typeof clientId !== "string" || typeof scope !== "string" || typeof resource !== "string") {
      return DENIED();
    }

    const at = now();
    let status;
    let record;
    let startedAt;
    try {
      status = await accountStatusOf(accountId);
      record = await consentStore.get({ accountId, clientId });
      // 인가 요청이 처음 시작된 시각(/authorize, O472-M01). 이 시각보다 뒤에 기록된 동의는 이 요청에 쓰지 않는다.
      startedAt = await consentStore.getAuthorizationStart(authRequestKey(details.params));
    } catch (err) {
      if (err instanceof StorageUnavailableError) return UNAVAILABLE();
      throw err;
    }

    // 2) 계정 상태, 3) 동의 기록. 둘 중 하나라도 아니면 grant 없이 끝낸다.
    //    묶인 값이 없거나, 지금 기록의 consentRef·consentedAt이 묶인 값과 다르면 재동의다(옛 요청이 새 동의로 Grant를 만들지 못하게 막는다).
    // 동의가 이 요청의 시작 이전에 기록됐어야 한다(consentedAt < 시작 시각). 그렇지 않으면 재동의다.
    //    요청 시작 뒤에 생긴 기록(해제 후 재동의 포함)은 옛 요청에 편승하지 못한다. 재동의 뒤 같은 요청은 다시 열리지 않는다(종료).
    const boundOk = isNumber(startedAt) && record !== undefined && record !== null && record.consentedAt < startedAt;
    const accountOk = judgeAccount(status, { at }).ok === true;
    const consentOk = accountOk && boundOk && isValidConsent(record, status, { now: at, accountId, clientId, resource, scope, forReuse: true });
    if (!consentOk) {
      // 이 요청이 시작된 뒤에 기록된 동의(재동의 결과)는 이 요청의 세대가 아니다. 재동의 경로로 또 보내지 않고 끝낸다(R1: 무한 303 방지).
      // 재동의 뒤 Identity가 같은 uid로 돌아와도 같은 판정이 반복되지 않는다. 새 인가 요청만 새 세대로 묶는다.
      const recordedAfterRequest = record !== undefined && record !== null && isNumber(record.consentedAt) && isNumber(startedAt) && record.consentedAt >= startedAt;
      if (reconsentUrl && !recordedAfterRequest) return { statusCode: 303, headers: { location: reconsentUrl, "cache-control": "no-store" }, cookies: [], body: "" };
      const r = await invokeNode((req, res) => provider.interactionFinished(
        req, res, { error: "access_denied", error_description: "동의를 다시 받아야 한다" }, { mergeWithLastSubmission: false },
      ));
      return { statusCode: r.statusCode, headers: r.headers, cookies: r.cookies, body: "" };
    }

    // 4) 요청된 scope·resource만 담은 grant. 라이브러리 동의 분기와 같은 방식으로 누락분(details)만 더한다.
    //    백링크(upsert)가 실패하면 save가 던진다. 백링크는 방금 검증한 consentRef·consentedAt과 기록이 같을 때만 연결된다(O472-M01).
    try {
      const grant = details.grantId
        ? await provider.Grant.find(details.grantId)
        : new provider.Grant({ accountId, clientId });
      if (!grant || grant.accountId !== accountId || grant.clientId !== clientId) return DENIED();
      const missing = details.prompt?.details ?? {}; // 누락분은 prompt.details에 있다
      if (missing.missingOIDCScope) grant.addOIDCScope(missing.missingOIDCScope.join(" "));
      if (missing.missingOIDCClaims) grant.addOIDCClaims(missing.missingOIDCClaims);
      if (missing.missingResourceScopes) {
        for (const [indicator, list] of Object.entries(missing.missingResourceScopes)) grant.addResourceScope(indicator, list.join(" "));
      }
      // 위에서 확인한 묶인 값(= 지금 기록과 같다). 백링크 조건이 이 값과 기록이 같을 때만 연결한다.
      const bound = { consentRef: record.consentRef, consentedAt: record.consentedAt };
      const grantId = await grantConsentScope.run(bound, () => grant.save());
      const r = await invokeNode((req, res) => provider.interactionFinished(
        req, res, { consent: { grantId } }, { mergeWithLastSubmission: false },
      ));
      return { statusCode: r.statusCode, headers: r.headers, cookies: r.cookies, body: "" };
    } catch (err) {
      if (err instanceof StorageUnavailableError) return UNAVAILABLE();
      return json(503, { error: "ConsentUnavailable", error_description: "grant를 만들지 못했다. 잠시 후 다시 시도한다." });
    }
  };
}
