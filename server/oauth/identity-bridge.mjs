// Identity Bridge 로그인 핸드오프 소비 (RPL-448 2단계, YOU-CORE). interactionHandler 주입점에 붙는 어댑터다.
// 계약: harness-foundation-docs platform-v2-auth-contract.md §10.2 4단계, §10.2.b purpose 조건식, §17.2.b 소비 조건.
//
// Dev AI Access JWT는 이 Lambda가 검증하지 않는다. 근거 두 가지: (1) 계약 §10.2가 G2 확정 API의 Bearer 검증을 Identity에 둔다.
// (2) 작성자 확정안 aud=devai-identity-api이므로 OAuth Lambda는 이 토큰의 수신자가 아니다. 이 Lambda는 Identity가 쓴 핸드오프만 소비한다.
// scope 결합(계약 §10.2 #116 G3·G5)은 아직 발효되지 않은 계약에 의존한다(Draft). 정규화 상수는 scope-normalize.mjs 한 곳이다.
//
// 이 모듈은 1회용 login_bridge 핸드오프를 소비하고 결과만 돌려준다. AS 세션 생성(oidc-provider interaction 완료)은 아직 연결하지 않는다(NOT_RUN).
// 실패는 모두 같은 거부 응답이다. 소비됨·만료·purpose 불일치·결합값 불일치를 구분해 알려주지 않는다(존재·상태 누설 방지, fail-closed).
// 저장소 장애(스로틀·읽기 실패)는 503 StorageUnavailable이다.
//
// 미확정 값(UNKNOWN, 주입 설정으로만 받는다. 이 파일에 기본값이 없다):
//   - Identity 로그인 URL과 서버 간 호출 인증 방식: D-2 미정(§3.11.9). 이 어댑터는 호출하지 않는다.
//   - 콜백 경로와 nonce 파라미터 이름: 계약에 없다. OAUTH_LOGIN_CALLBACK_PATH, OAUTH_LOGIN_NONCE_PARAM으로 받는다.
import { RECONNECT_GUIDE, reconnectHtmlResponse, wantsHtml } from "./user-guide.mjs";
import { StorageUnavailableError, sha256Hex } from "./dynamo-adapter.mjs";
import { normalizeScope } from "./scope-normalize.mjs";
import { judgeAccount } from "./account-policy.mjs";
import { BIND_COOKIE_NAME, bindingHash as computeBindingHash, isWellFormedBindCookie, matchesStoredBindSecret } from "./bind.mjs";

/** 서버 코드의 상수. 요청값에서 읽지 않는다(계약 §10.2.b, R1-N02). */
export const LOGIN_BRIDGE_PURPOSE = "login_bridge";
export const DISCONNECT_PURPOSE = "disconnect";
const GENERIC_DENIED = { ok: false, status: 403, error: "login_denied" };

/**
 * login_bridge 핸드오프를 1회 소비한다.
 * 조건식은 §17.2.b 기존 조건에 purpose를 AND로 더한 것이다. 값은 모두 서버가 정한다.
 * @returns {Promise<{ok: true, accountId: string, clientId: string, consentedAt: number} | {ok: false, status: 403, error: string}>}
 */
export function createLoginBridgeConsumer({ client, commands, tableName, now = () => Math.floor(Date.now() / 1000), accountStatusOf }) {
  if (!client || typeof client.send !== "function") throw new Error("Identity 핸드오프 클라이언트 주입이 없다");
  if (typeof tableName !== "string" || tableName === "") throw new Error("Identity 핸드오프 테이블 이름이 없다");
  // 계정 상태 재확인은 계약 §10.2 4단계 필수다. 주입이 없으면 검사 없이 통과시키지 않고 생성 단계에서 막는다(createConsentHandler와 같은 방식).
  if (typeof accountStatusOf !== "function") throw new Error("계정 상태 읽기 주입이 없다");

  return {
    /**
     * @param {object} p
     * @param {string} p.nonce 브라우저가 돌려준 불투명 nonce (원문은 저장하지 않고 해시로만 조회한다)
     * @param {string} p.bindingHash 서버가 쿠키와 자신의 레코드로 다시 계산한 결합값
     * @param {string} p.clientId 대기 중인 인가 요청의 clientId
     */
    async consume({ nonce, bindingHash, clientId }) {
      if (typeof nonce !== "string" || nonce === "" || typeof bindingHash !== "string" || typeof clientId !== "string") {
        return GENERIC_DENIED;
      }
      const at = now();
      let out;
      try {
        out = await client.send(new commands.UpdateCommand({
          TableName: tableName,
          Key: { nonceHash: sha256Hex(nonce) },
          UpdateExpression: "SET #consumedAt = :at",
          ConditionExpression: "attribute_exists(#nonceHash) AND attribute_not_exists(#consumedAt) AND #expiresAt > :at AND #purpose = :loginBridge AND #bindingHash = :binding AND #clientId = :clientId AND attribute_exists(#consentedAt) AND #consentedAt <= :nowPlusO2",
          ExpressionAttributeNames: {
            "#consumedAt": "consumedAt", "#nonceHash": "nonceHash", "#expiresAt": "expiresAt", "#purpose": "purpose",
            "#bindingHash": "bindingHash", "#clientId": "clientId", "#consentedAt": "consentedAt",
          },
          ExpressionAttributeValues: { ":at": at, ":loginBridge": LOGIN_BRIDGE_PURPOSE, ":binding": bindingHash, ":clientId": clientId, ":nowPlusO2": at + 10 },
          ReturnValues: "ALL_NEW",
        }));
      } catch (err) {
        if (err?.name === "ConditionalCheckFailedException") return GENERIC_DENIED; // 소비됨·만료·purpose·결합 불일치를 구분하지 않는다
        throw new StorageUnavailableError(err); // 스로틀·읽기·쓰기 장애는 503
      }
      const item = out?.Attributes;
      if (!item || typeof item.accountId !== "string" || item.accountId === "" || !Number.isSafeInteger(item.consentedAt)) {
        return GENERIC_DENIED;
      }
      // 계약 §10.2 4단계: 소비 뒤 account_status, devAiAccess, consentedAt > mcpRevokedAfter를 같은 읽기로 다시 확인한다(부록 P.6).
      // 하나라도 실패하면 동의 기록과 세션을 만들지 않는다. 기준은 현재 시각이 아니라 핸드오프의 consentedAt(epoch 초)이고, 같은 시각은 거부한다.
      // 계정 상태 읽기 실패는 503으로 던진다(없음으로 보지 않는다).
      let status;
      try { status = await accountStatusOf(item.accountId); } catch (err) { throw new StorageUnavailableError(err); }
      if (!judgeAccount(status, { at: item.consentedAt }).ok) return GENERIC_DENIED;
      // scope는 Identity가 G2에서 핸드오프에 쓴 G5 정규화 값이다(계약 §10.2 #116 §17.2.b, 미발효). 비교는 호출자(콜백)가 interaction 값과 한다.
      return { ok: true, accountId: item.accountId, clientId: item.clientId, consentedAt: item.consentedAt, interactionUid: item.interactionUid, scope: typeof item.scope === "string" ? item.scope : undefined,
        ...(typeof status.mcpRevokedAfter === "number" ? { mcpRevokedAfter: status.mcpRevokedAfter } : {}) };
    },
  };
}

/**
 * disconnect 핸드오프를 1회 소비한다(계약 §10.2.b). consentedAt 조건은 없다.
 * Family 폐기, disconnectId 응답, disconnectKey 재시도 멱등은 아직 없다(차이 목록, NOT_RUN).
 * @returns {Promise<{ok: true, accountId: string, clientId: string, disconnectKey: string} | {ok: false, status: 403, error: string}>}
 */
export function createDisconnectHandoffConsumer({ client, commands, tableName, now = () => Math.floor(Date.now() / 1000) }) {
  if (!client || typeof client.send !== "function") throw new Error("Identity 핸드오프 클라이언트 주입이 없다");
  if (typeof tableName !== "string" || tableName === "") throw new Error("Identity 핸드오프 테이블 이름이 없다");
  return {
    async consume({ nonce, bindingHash, clientId }) {
      if (typeof nonce !== "string" || nonce === "" || typeof bindingHash !== "string" || typeof clientId !== "string") return GENERIC_DENIED;
      const at = now();
      let out;
      try {
        out = await client.send(new commands.UpdateCommand({
          TableName: tableName,
          Key: { nonceHash: sha256Hex(nonce) },
          UpdateExpression: "SET #consumedAt = :at",
          ConditionExpression: "attribute_exists(#nonceHash) AND attribute_not_exists(#consumedAt) AND #expiresAt > :at AND #purpose = :disconnect AND #bindingHash = :binding AND #clientId = :clientId AND attribute_exists(#accountId) AND attribute_exists(#disconnectKey)",
          ExpressionAttributeNames: {
            "#consumedAt": "consumedAt", "#nonceHash": "nonceHash", "#expiresAt": "expiresAt", "#purpose": "purpose",
            "#bindingHash": "bindingHash", "#clientId": "clientId", "#accountId": "accountId", "#disconnectKey": "disconnectKey",
          },
          ExpressionAttributeValues: { ":at": at, ":disconnect": DISCONNECT_PURPOSE, ":binding": bindingHash, ":clientId": clientId },
          ReturnValues: "ALL_NEW",
        }));
      } catch (err) {
        if (err?.name === "ConditionalCheckFailedException") return GENERIC_DENIED;
        throw new StorageUnavailableError(err);
      }
      const item = out?.Attributes;
      if (!item || typeof item.accountId !== "string" || typeof item.disconnectKey !== "string") return GENERIC_DENIED;
      return { ok: true, accountId: item.accountId, clientId: item.clientId, disconnectKey: item.disconnectKey };
    },
  };
}

// 로그인 콜백 고정 경로와 nonce 파라미터(계약 §10.2 로그인 콜백 계약, D4). 설정으로 바꾸지 않는다(열린 리다이렉트·임의 콜백 금지).
export const LOGIN_CALLBACK_PATH = "/oauth/login/callback";
export const LOGIN_NONCE_PARAM = "nonce";
export const INTERACTION_COOKIE = "_interaction";
// 서버 interaction 레코드의 purpose(로그인 경로). 해제 경로의 "disconnect"와 구분한다.
export const LOGIN_INTERACTION_PURPOSE = "login";

export const INTERACTION_SIG_COOKIE = "_interaction.sig";
const COOKIE_VALUE_RE = /^[A-Za-z0-9_-]{1,512}$/;
const CALLBACK_COOKIE_ATTRS = "HttpOnly; Secure; SameSite=Lax";

/**
 * 로그인 콜백 전용 interaction 쿠키 사본(D-8). oidc-provider는 _interaction 쿠키의 Path를 상호작용 화면 경로(/interaction/<uid>)로 정해서,
 * 고정 콜백 경로(/oauth/login/callback, 계약 §10.2 로그인 콜백 계약 D4)로 돌아오는 브라우저 요청에는 이 쿠키가 실리지 않는다.
 * 그래서 로그인 시작 응답(상호작용 경로 위, 브라우저가 쿠키 두 개를 보낸 요청)에서 받은 서명 쿠키 값을 **그대로** 콜백 경로 한 곳에만 다시 내린다.
 * 서명은 건드리지 않으므로 새로 만드는 값이 없다. 원래 쿠키의 Path는 넓히지 않고, __Host-devai_bind(Path=/) 결합과 bindingHash 재계산은 그대로다.
 * 값 형식이 이상하거나 한쪽이 없으면 빈 배열이다(콜백이 쿠키 없음으로 403 — fail-closed).
 * @returns {string[]} Set-Cookie 문자열 목록
 */
export function interactionCallbackCookies(headers, callbackPath, maxAgeSeconds) {
  const uid = readCookie(headers, INTERACTION_COOKIE);
  const sig = readCookie(headers, INTERACTION_SIG_COOKIE);
  if (typeof uid !== "string" || typeof sig !== "string" || !COOKIE_VALUE_RE.test(uid) || !COOKIE_VALUE_RE.test(sig)) return [];
  const attrs = `Path=${callbackPath}; Max-Age=${maxAgeSeconds}; ${CALLBACK_COOKIE_ATTRS}`;
  return [`${INTERACTION_COOKIE}=${uid}; ${attrs}`, `${INTERACTION_SIG_COOKIE}=${sig}; ${attrs}`];
}

/** 콜백이 끝난 뒤 위 사본을 지운다. */
export function clearInteractionCallbackCookies(callbackPath) {
  const attrs = `Path=${callbackPath}; Max-Age=0; ${CALLBACK_COOKIE_ATTRS}`;
  return [`${INTERACTION_COOKIE}=; ${attrs}`, `${INTERACTION_SIG_COOKIE}=; ${attrs}`];
}

// oidc-provider 브라우저 세션 쿠키(기본 이름 _session, 서명 _session.sig). provider-config의 cookies 설정은 이름을 바꾸지 않는다.
const BROWSER_SESSION_COOKIE_ATTRS = "Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax";
/** 이전 브라우저 세션 쿠키를 만료시킨다. 세션 레코드는 건드리지 않는다(Grant 폐기 없음). */
export function clearBrowserSessionCookies() {
  return [`_session=; ${BROWSER_SESSION_COOKIE_ATTRS}`, `_session.sig=; ${BROWSER_SESSION_COOKIE_ATTRS}`];
}

/** Cookie 헤더에서 이름이 같은 값만 꺼낸다. 없으면 undefined. */
export function readCookie(headers, name) {
  const raw = typeof headers?.cookie === "string" ? headers.cookie : "";
  for (const part of raw.split(";")) {
    const idx = part.indexOf("=");
    if (idx < 0) continue;
    if (part.slice(0, idx).trim() === name) return part.slice(idx + 1).trim();
  }
  return undefined;
}

/**
 * OAuth Lambda의 interactionHandler를 만든다. 콜백 경로 한 곳만 받아들이고, 나머지는 404로 닫는다.
 * 순서(fail-closed). 해제 경로(disconnect-flow)와 같은 방식이다.
 *   1) 상호작용 쿠키(_interaction)의 uid가 없으면 403. 소비하지 않는다.
 *   2) 콜백 쿼리는 nonce 하나다(계약 §10.2). 쿼리의 uid는 읽지도 판정에 쓰지도 않는다. 결합은 쿠키 uid로만 한다.
 *   3) __Host-devai_bind 쿠키가 없거나 형식이 틀리면 403. 소비하지 않는다.
 *   4) 서버 interaction 레코드(loadInteraction)를 읽는다. 없거나, purpose가 login이 아니거나, 만료됐거나,
 *      쿠키 bindSecret이 저장된 해시와 다르면 403. 소비하지 않는다. clientId도 이 레코드에서만 가져온다.
 *   5) bindingHash는 쿠키 bindSecret과 uid로 서버가 다시 계산한다(bind.mjs). 요청 쿼리의 bindingHash가 있으면 비교만 하고,
 *      같지 않으면 403이다. 요청 값으로 소비하지 않는다.
 *   6) 로그인 핸드오프를 1회 소비한다. 거부면 403, 저장소 오류는 503(StorageUnavailable).
 *   7) finishInteraction(주입)이 없으면 503 LoginUnavailable로 닫는다. 있으면 그 결과(provider 응답)만 낸다.
 * finishInteraction은 oidc-provider의 interactionFinished를 감싼 주입점이다. 실제 연결은 NOT_RUN이다
 * (Node req·res를 provider에 넘기는 경로가 아직 없다). 연결 전에는 성공 응답을 절대 만들지 않는다.
 * @param {object} opts
 * @param {{consume: Function}} opts.consumer createLoginBridgeConsumer 결과
 * @param {string} opts.callbackPath 콜백 경로(설정 주입, 기본값 없음)
 * @param {string} opts.nonceParam nonce 쿼리 파라미터 이름(설정 주입, 기본값 없음)
 * @param {(ctx: {uid: string, accountId: string, clientId: string}) => Promise<{statusCode: number, headers?: object, body?: string}>} [opts.finishInteraction]
 * @param {(uid: string) => Promise<{purpose: string, clientId: string, bindSecretHash: string, expiresAt: number}|undefined>} opts.loadInteraction
 *   서버 interaction 레코드 읽기(ConsistentRead, 주입). 없으면 undefined. 저장소 오류는 StorageUnavailableError로 던진다.
 * @param {({uid: string}) => Promise<void>} [opts.detachBrowserSession] 완료 직전에 이 상호작용의 이전 브라우저 세션 연결을 끊는다(RPL-447 계정 전환).
 *   X의 세션 연결을 끊어야 resume이 X와 Y의 불일치(end_session 확인 POST)로 가지 않는다. X의 Grant는 건드리지 않는다. 주입이 없으면 끊지 않는다.
 * @param {() => number} [opts.now] 시계(초)
 */
export function createLoginInteractionHandler({ consumer, callbackPath, nonceParam, finishInteraction, loadInteraction, step2, detachBrowserSession, now = () => Math.floor(Date.now() / 1000) }) {
  if (typeof callbackPath !== "string" || !callbackPath.startsWith("/")) throw new Error("콜백 경로 설정이 없다");
  if (typeof nonceParam !== "string" || nonceParam === "") throw new Error("nonce 파라미터 설정이 없다");
  if (finishInteraction !== undefined && typeof finishInteraction !== "function") throw new Error("finishInteraction은 함수여야 한다");
  if (typeof loadInteraction !== "function") throw new Error("서버 interaction 읽기 주입이 없다");
  // 세션 완료 전에는 2단계(동의 세대·interaction 원자 쓰기)가 반드시 있어야 한다. 없이 세션을 만들면 계약 G1을 건너뛴다(fail-closed).
  if (finishInteraction !== undefined && (step2 === null || typeof step2 !== "object" || typeof step2.commit !== "function" || typeof step2.clockReady !== "function")) {
    throw new Error("2단계(step2) 주입 없이 세션 완료를 연결할 수 없다");
  }
  // failureHtml: 브라우저 요청이면 재연결 안내 화면으로 바꾸는 표식이다. 바깥 경계(loginInteraction 래퍼)가 떼고 바꾼다.
  const denied = () => ({ statusCode: 403, headers: { "content-type": "application/json" }, body: JSON.stringify({ error: "login_denied", guide: RECONNECT_GUIDE }), failureHtml: true });
  const storageUnavailableResponse = () => ({ statusCode: 503, headers: { "content-type": "application/json", "retry-after": "5" }, body: JSON.stringify({ error: "StorageUnavailable", error_description: "저장소가 일시적으로 응답하지 않는다. 잠시 후 다시 시도한다." }), failureHtml: true });
  // 2단계 실패: 상태를 바꾸지 않고, 새 /authorize에서 처음부터 다시 시작하라고만 안내한다(계약 §10.2 G1 (c)).
  const restartDenied = () => ({ statusCode: 403, headers: { "content-type": "application/json" }, body: JSON.stringify({ error: "login_denied", guide: RECONNECT_GUIDE, error_description: "처음부터 다시 시작한다(새 /authorize)" }), failureHtml: true });
  const unavailable = () => ({ statusCode: 503, headers: { "content-type": "application/json" }, body: JSON.stringify({ error: "LoginUnavailable", error_description: "로그인 세션 연결이 아직 없다." }) });
  const run = async function loginInteraction({ path, query, headers, invokeNode }) {
    if (path !== callbackPath) return { statusCode: 404, headers: { "content-type": "application/json" }, body: JSON.stringify({ error: "not_found" }) };
    const cookieUid = readCookie(headers, INTERACTION_COOKIE);
    if (typeof cookieUid !== "string" || cookieUid === "") return denied();
    const params = new URLSearchParams(query.replace(/^\?/, ""));
    const bindCookie = readCookie(headers, BIND_COOKIE_NAME);
    if (!isWellFormedBindCookie(bindCookie)) return denied();
    let rec;
    try {
      rec = await loadInteraction(cookieUid);
    } catch (err) {
      if (err instanceof StorageUnavailableError) return storageUnavailableResponse();
      throw err;
    }
    if (!rec || rec.purpose !== LOGIN_INTERACTION_PURPOSE || typeof rec.clientId !== "string" || rec.clientId === ""
      || typeof rec.expiresAt !== "number" || rec.expiresAt <= now()) return denied();
    // 로그인 레코드의 uid와 oidc Interaction의 uid가 같아야 한다. 다르면 거부한다(fail-closed).
    if (rec.uid !== cookieUid) return denied();
    if (!matchesStoredBindSecret(bindCookie, rec.bindSecretHash)) return denied();
    // bindingHash는 서버가 쿠키와 uid로 다시 계산한다. 요청 쿼리 값은 비교 대상일 뿐 신뢰 근거가 아니다.
    const serverBinding = computeBindingHash(bindCookie, cookieUid);
    const claimed = params.get("bindingHash");
    if (claimed !== null && claimed !== serverBinding) return denied();
    const nonce = params.get(nonceParam) ?? undefined;
    // 핸드오프는 1회용이다. 시계 판독이 synced가 아니면 소비하지 않고 503으로 닫아, 같은 요청을 다시 쓸 수 있게 한다.
    if (typeof finishInteraction === "function" && step2.clockReady() !== true) return storageUnavailableResponse();
    let result;
    try {
      result = await consumer.consume({ nonce, bindingHash: serverBinding, clientId: rec.clientId });
    } catch (err) {
      if (err instanceof StorageUnavailableError) return storageUnavailableResponse();
      throw err;
    }
    if (!result.ok) return denied();
    if (typeof finishInteraction !== "function") return unavailable();
    // 계약 §10.2 #116 G5 (4): 핸드오프 scope와 interaction scope가 정규화 후 정확히 같아야 한다. 핸드오프에 scope가 없거나 다르면
    // 세션·Grant·동의 세대 쓰기 없이 처음부터 다시 시작시킨다(fail-closed). 이 시점에 step2는 아직 호출되지 않았다.
    {
      const hs = typeof result.scope === "string" ? normalizeScope(result.scope) : null;
      const is = typeof rec.scope === "string" ? normalizeScope(rec.scope) : null;
      if (hs === null || is === null || hs !== is) return restartDenied();
    }
    // 계약 §10.2 G1 2단계: interaction·AuthTx·동의 세대를 한 TransactWrite로 정한다. 실패하면 세션을 만들지 않는다.
    // interactionUid는 쿠키 uid다. 핸드오프 행은 uid를 싣지 않는다(G2 필드 목록). 결합은 bindingHash(uid 포함)가 맡는다.
    if (typeof rec.cid !== "string" || rec.cid === "" || typeof cookieUid !== "string"
      || typeof rec.resource !== "string" || rec.resource === "" || typeof rec.scope !== "string" || rec.scope === "") return restartDenied();
    try {
      await step2.commit({
        cookieUid, interactionUid: cookieUid, transactionId: rec.cid, accountId: result.accountId,
        clientId: result.clientId, consentedAt: result.consentedAt, consentRef: sha256Hex(nonce),
        resource: rec.resource, scope: rec.scope, mcpRevokedAfter: result.mcpRevokedAfter, now: now(),
      });
    } catch (err) {
      if (err?.name === "Step2RejectedError") return restartDenied();
      if (err instanceof StorageUnavailableError) return storageUnavailableResponse();
      throw err;
    }
    // 계정 전환(RPL-447): 이 브라우저에 남은 이전 세션(_session)을 분리한다. 세션 쓰기 실패면 세션을 완료하지 않는다(fail-closed).
    // 분리 대상은 브라우저 세션 연결뿐이다. Grant·Consent·AuthTx는 건드리지 않는다.
    let detachedCookies = [];
    if (typeof detachBrowserSession === "function") {
      try {
        await detachBrowserSession({ uid: cookieUid });
      } catch (err) {
        // 2단계는 이미 커밋됐다. 저장소 장애면 재시도가 성공하지 못하므로 503 대신 재연결 안내(403)로 닫는다(새 /authorize로 다시 시작).
        if (err instanceof StorageUnavailableError) return restartDenied();
        throw err;
      }
      detachedCookies = clearBrowserSessionCookies();
    }
    const done = await finishInteraction({ uid: cookieUid, accountId: result.accountId, clientId: result.clientId, invokeNode });
    // 콜백 전용 쿠키 사본은 쓰임이 끝났으므로 지운다(원래 경로 쿠키는 provider가 지운다).
    return { ...done, cookies: [...(Array.isArray(done?.cookies) ? done.cookies : []), ...detachedCookies, ...clearInteractionCallbackCookies(callbackPath)] };
  };
  // 바깥 경계: 실패 응답의 표식을 떼고, 브라우저 요청(Accept: text/html)이면 재연결 안내 화면으로 바꾼다. 상태 코드는 그대로다.
  return async function loginInteraction(input) {
    const r = await run(input);
    if (!r || r.failureHtml !== true) return r;
    const { failureHtml, ...plain } = r;
    if (!wantsHtml(input.headers)) return plain;
    const retry = plain.headers?.["retry-after"];
    return reconnectHtmlResponse(plain.statusCode, retry !== undefined ? { "retry-after": retry } : {});
  };
}
