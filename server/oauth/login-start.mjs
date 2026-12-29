// 로그인 시작 (RPL-447 G3, 계약 platform-v2-auth-contract.md §10.2 G3·M-9·쿠키 규칙).
// 동의 단계 주소로 들어온 로그인 프롬프트(prompt.name === "login")를 Identity 로그인 주소로 넘긴다.
//   1) 상호작용 정보(uid·cid·clientId·resource·scope)는 consent-flow가 interactionDetails에서 읽어 넘긴다. 여기서 형식을 다시 본다.
//   2) 서버 LoginInteraction 레코드를 쓴다(purpose=login, bindSecretHash, expiresAt = now + 600). 원문 비밀은 저장하지 않는다.
//   3) __Host-devai_bind 쿠키를 발급한다(새 bindSecret, M-9).
//   4) 302로 Identity 로그인 주소에 쿼리 네 개(clientId, interactionUid, bindingHash, scope)만 실어 보낸다.
//      scope는 /authorize 요청의 scope를 정규화(scope-normalize.mjs)해 interaction 레코드에 저장한 값이다(계약 §10.2 #116 G3·G5, 미발효).
//      쿼리 값은 서명되지 않는다. 위변조 방지는 소비 단계의 scope 정확 일치(identity-bridge, login 콜백)가 맡는다.
// 같은 uid를 다시 열었을 때는 쿠키 비밀이 저장된 해시와 맞고 만료 전일 때만 같은 값으로 다시 302한다. 아니면 403이다(처음부터 다시 시작).
// 저장소 장애는 503이다. 응답 본문과 로그에는 nonce·쿠키 값·bindingHash 원문을 넣지 않는다.
import { RECONNECT_GUIDE } from "./user-guide.mjs";
import { BIND_COOKIE_NAME, bindCookieHeader, bindingHash, matchesStoredBindSecret, newBindSecret, storedBindSecretHash } from "./bind.mjs";
import { readCookie, LOGIN_INTERACTION_PURPOSE, LOGIN_CALLBACK_PATH, interactionCallbackCookies } from "./identity-bridge.mjs";
import { normalizeScope } from "./scope-normalize.mjs";
import { isOfficialClientId } from "./official-clients.mjs";

export const LOGIN_INTERACTION_PREFIX = "LoginInteraction#";
export const LOGIN_INTERACTION_TTL_SECONDS = 600; // 쿠키 Max-Age와 같다
const CLIENT_ID_RE = /^[A-Za-z0-9_-]{1,64}$/; // 계약 G3 형식. 공식 앱 주소 두 개는 정확히 일치할 때만 함께 받는다(RPL-605)
const PRINTABLE = /^[\x21-\x7e]+$/;
const MAX_UID = 128;
const SAFE_HEADERS = { "cache-control": "no-store", "referrer-policy": "no-referrer" };

const denied = () => ({ statusCode: 403, headers: { "content-type": "application/json", ...SAFE_HEADERS }, body: JSON.stringify({ error: "login_denied", guide: RECONNECT_GUIDE }) });
const unavailable = () => ({ statusCode: 503, headers: { "content-type": "application/json", ...SAFE_HEADERS, "retry-after": "5" }, body: JSON.stringify({ error: "LoginUnavailable", error_description: "로그인 시작을 처리할 수 없다. 잠시 후 다시 시도한다." }) });

/**
 * Identity 로그인 주소를 검사한다. https, 자격 증명·query·fragment 없음. 아니면 던진다(설정 오류는 조립에서 막는다).
 * @returns {string} 정규화된 주소
 */
export function identityLoginTarget(raw) {
  let u;
  try { u = new URL(raw); } catch { throw new Error("Identity 로그인 주소 형식이 아니다"); }
  if (u.protocol !== "https:" || u.username !== "" || u.password !== "" || u.search !== "" || u.hash !== "") {
    throw new Error("Identity 로그인 주소는 https이고 query·fragment가 없어야 한다");
  }
  return u.href;
}

/**
 * @param {object} deps
 * @param {{send: Function}} deps.client DynamoDB 문서 클라이언트
 * @param {object} deps.commands DynamoDB 명령 묶음(GetCommand·PutCommand)
 * @param {string} deps.tableName 토큰(oauth-state) 테이블. oidc Interaction과 같은 테이블이다.
 * @param {string} deps.identityLoginUrl 설정값(OAUTH_IDENTITY_LOGIN_URL). 요청값으로 바꾸지 않는다(열린 리다이렉트 금지).
 * @param {() => number} deps.now 시계(초)
 */
export function createLoginStart({ client, commands, tableName, identityLoginUrl, now, newSecret = newBindSecret }) {
  if (!client || typeof client.send !== "function") throw new Error("로그인 시작 저장소 클라이언트가 없다");
  if (typeof tableName !== "string" || tableName === "") throw new Error("로그인 시작 테이블 이름이 없다");
  const target = identityLoginTarget(identityLoginUrl);
  if (typeof now !== "function") throw new Error("시계 주입이 없다");

  const redirect = (uid, clientId, scope, secret, cookies) => {
    const loc = new URL(target);
    loc.searchParams.set("clientId", clientId);
    loc.searchParams.set("interactionUid", uid);
    loc.searchParams.set("bindingHash", bindingHash(secret, uid));
    loc.searchParams.set("scope", scope);
    return { statusCode: 302, headers: { location: loc.href, ...SAFE_HEADERS }, cookies, body: "" };
  };

  /**
   * @param {object} p
   * @param {string} p.uid 상호작용 uid(_interaction 쿠키와 경로가 같다. consent-flow가 확인했다)
   * @param {object} p.details provider.interactionDetails 결과
   * @param {object} p.headers 요청 헤더(쿠키 포함)
   */
  return async function loginStart({ uid, details, headers }) {
    const clientId = details?.params?.client_id;
    const resource = details?.params?.resource;
    const rawScope = details?.params?.scope;
    const scope = normalizeScope(rawScope); // 규칙 위반이면 null → 아래에서 거부(고쳐 받지 않는다)
    const cid = details?.cid;
    if (typeof uid !== "string" || uid === "" || uid.length > MAX_UID || !PRINTABLE.test(uid)) return denied();
    if (typeof clientId !== "string" || !(CLIENT_ID_RE.test(clientId) || isOfficialClientId(clientId)) || typeof resource !== "string" || resource === ""
      || typeof scope !== "string" || scope === "" || typeof cid !== "string" || cid === "") {
      return denied();
    }
    const at = now();
    const key = `${LOGIN_INTERACTION_PREFIX}${uid}`;
    const existingCookie = readCookie(headers, BIND_COOKIE_NAME);

    let rec;
    try {
      rec = (await client.send(new commands.GetCommand({ TableName: tableName, Key: { pk: key }, ConsistentRead: true })))?.Item;
    } catch {
      return unavailable();
    }
    if (rec !== undefined) {
      // 이미 시작된 상호작용: 같은 브라우저(쿠키 비밀이 저장 해시와 같음)이고 만료 전일 때만 같은 값으로 다시 보낸다.
      const sameBrowser = rec.purpose === LOGIN_INTERACTION_PURPOSE && rec.clientId === clientId
        && typeof rec.expiresAt === "number" && rec.expiresAt > at && matchesStoredBindSecret(existingCookie, rec.bindSecretHash);
      // 재진입도 저장된 rec.scope를 그대로 보낸다(요청 값으로 다시 만들지 않는다). 저장값이 정규 형태가 아니면 거부한다.
      if (sameBrowser && normalizeScope(rec.scope) !== rec.scope) return denied();
      return sameBrowser ? redirect(uid, clientId, rec.scope, existingCookie, interactionCallbackCookies(headers, LOGIN_CALLBACK_PATH, LOGIN_INTERACTION_TTL_SECONDS)) : denied();
    }

    const secret = newSecret();
    try {
      await client.send(new commands.PutCommand({
        TableName: tableName,
        Item: {
          pk: key,
          purpose: LOGIN_INTERACTION_PURPOSE,
          uid,
          cid,
          clientId,
          resource,
          scope,
          bindSecretHash: storedBindSecretHash(secret),
          createdAt: at,
          expiresAt: at + LOGIN_INTERACTION_TTL_SECONDS,
        },
        ConditionExpression: "attribute_not_exists(#pk)",
        ExpressionAttributeNames: { "#pk": "pk" },
      }));
    } catch (err) {
      if (err?.name === "ConditionalCheckFailedException") return denied(); // 동시에 다른 요청이 먼저 썼다
      return unavailable();
    }
    return redirect(uid, clientId, scope, secret, [bindCookieHeader(secret), ...interactionCallbackCookies(headers, LOGIN_CALLBACK_PATH, LOGIN_INTERACTION_TTL_SECONDS)]);
  };
}
