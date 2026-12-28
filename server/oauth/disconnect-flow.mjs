// 해제 시작·소비 HTTP 경로 (RPL-448 2단계, 계약 §10.2.b 1·4·5단계). 기능은 기본 OFF다(P1–P4 활성화 차단 전제).
//
// 시작(GET /disconnect/start?clientId=&disconnectKey=):
//   - 난수 interactionUid를 만들고 해제 interaction(purpose=disconnect)을 기록한다. 인가 interaction과 uid를 공유하지 않는다.
//   - __Host-devai_bind 쿠키가 있으면 재사용하고, 없으면 새 bindSecret을 M-9 사양으로 발급한다.
//   - 응답은 bindingHash와 interactionUid만 낸다. bindSecret은 내보내지 않는다(쿠키로만 간다).
//   - 저장소에는 SHA-256(bindSecret)만 둔다.
//
// 소비(POST /disconnect/consume, body: {nonce, interactionUid}):
//   - 쿠키가 없거나, interaction이 없거나, 끝났거나, 쿠키 해시가 맞지 않으면 핸드오프를 건드리지 않고 403이다.
//   - bindingHash를 쿠키와 서버 레코드로 다시 계산해 consume 조건에 쓴다.
//   - accountId·clientId·disconnectKey는 consume 응답(ALL_NEW)에서만 가져온다. 요청 본문의 값은 쓰지 않는다.
//   - 그 accountId가 허용 목록에 없으면 해제 서비스를 부르지 않고 503이다(RPL-447). 해제 기록·동의 마커·Grant는 바뀌지 않는다.
//   - 응답은 {status, disconnectId}만 낸다.
import { DEFAULT_CLOCK_SKEW_SECONDS, StorageUnavailableError } from "./dynamo-adapter.mjs";
import {
  BIND_COOKIE_NAME, bindCookieHeader, bindingHash, clearBindCookieHeader, isWellFormedBindCookie,
  matchesStoredBindSecret, newBindSecret, storedBindSecretHash,
} from "./bind.mjs";
import { readCookie } from "./identity-bridge.mjs";
import { startRefusedHtmlResponse, wantsHtmlNavigation } from "./disconnect-page.mjs";

export const DISCONNECT_INTERACTION_PREFIX = "DisconnectInteraction#";
export const DISCONNECT_INTERACTION_TTL_SECONDS = 600; // 쿠키 Max-Age와 같다
const PRINTABLE = /^[\x21-\x7e]+$/; // 인쇄 가능 ASCII, 공백 없음
const MAX_FIELD = 128;
const NO_STORE = { "content-type": "application/json", "cache-control": "no-store", "referrer-policy": "no-referrer" };

const json = (statusCode, payload, cookies = []) => ({ statusCode, headers: NO_STORE, cookies, body: JSON.stringify(payload) });
const unavailable = () => json(503, { error: "DisconnectUnavailable", error_description: "연결 해제를 처리할 수 없다. 잠시 후 다시 시도한다." });
const wellFormedField = (v) => typeof v === "string" && v.length > 0 && v.length <= MAX_FIELD && PRINTABLE.test(v);
// nonce와 interactionUid 형식: base64url 43자(계약 §10.2.b, 페이지 스크립트와 같은 정규식).
export const NONCE_RE = /^[A-Za-z0-9_-]{43}$/;
// 시작 응답 헤더(303 Location은 설정 상수다. 요청값을 쓰지 않는다).
// 시작 거부(503)는 최상위 이동이면 안내 HTML, 그 밖이면 JSON이다(RPL-644). 소비 경로는 이 함수를 쓰지 않는다.
function startUnavailable(headers, returnUrl) {
  return wantsHtmlNavigation(headers) ? startRefusedHtmlResponse({ returnUrl }) : unavailable();
}
const REDIRECT_HEADERS = (location) => ({ location, "cache-control": "no-store", "referrer-policy": "no-referrer" });

/**
 * 해제 시작 핸들러.
 * @param {object} deps
 * @param {string} [deps.clientId] 설정된 클라이언트 식별자 하나(clientIds가 없을 때 쓴다). 다른 값은 거부한다.
 * @param {string[]} [deps.clientIds] 해제를 허용할 클라이언트 식별자 목록(RPL-605: claude.ai·ChatGPT 각각). 목록 밖 값은 거부한다.
 * @param {{send: Function}} deps.client DynamoDB 문서 클라이언트
 * @param {object} deps.commands DynamoDB 명령 묶음(PutCommand 필요)
 * @param {string} deps.tableName 토큰(oauth-state) 테이블
 * @param {() => number} deps.now 시계(초)
 */
export function createDisconnectStart({ clientId, clientIds, client, commands, tableName, now, returnUrl, newUid = () => newBindSecret(), newSecret = newBindSecret }) {
  const allowed = clientIds === undefined ? [clientId] : clientIds;
  if (!Array.isArray(allowed) || allowed.length === 0 || allowed.some((c) => typeof c !== "string" || c === "")) throw new Error("클라이언트 식별자가 없다");
  if (!client || typeof client.send !== "function" || typeof tableName !== "string" || tableName === "") throw new Error("해제 시작 저장소가 없다");
  return async function disconnectStart({ method, query, headers }) {
    if (method !== "GET") return json(405, { error: "method_not_allowed" });
    // 복귀 주소가 설정되지 않았으면 시작하지 않는다(fail-closed). 요청의 어떤 값도 복귀 주소로 쓰지 않는다.
    if (typeof returnUrl !== "string" || returnUrl === "") return startUnavailable(headers, returnUrl);
    const params = new URLSearchParams(String(query ?? "").replace(/^\?/, ""));
    const reqClient = params.get("clientId");
    const disconnectKey = params.get("disconnectKey");
    if (reqClient === null || !allowed.includes(reqClient) || !wellFormedField(disconnectKey)) return json(400, { error: "invalid_request" });

    const existing = readCookie(headers, BIND_COOKIE_NAME);
    const reuse = isWellFormedBindCookie(existing);
    const secret = reuse ? existing : newSecret();
    const uid = newUid(); // 난수 interactionUid(base64url 43자, 인쇄 가능 ASCII)
    const at = now();
    try {
      await client.send(new commands.PutCommand({
        TableName: tableName,
        Item: {
          pk: `${DISCONNECT_INTERACTION_PREFIX}${uid}`,
          purpose: "disconnect",
          clientId: reqClient, // RPL-605: 허용 목록에서 확인한 클라이언트(claude.ai 또는 ChatGPT)
          disconnectKey,
          bindSecretHash: storedBindSecretHash(secret),
          createdAt: at,
          expiresAt: at + DISCONNECT_INTERACTION_TTL_SECONDS,
          // 물리 삭제용이다. 만료 판정은 expiresAt만 쓴다(RPL-619: ttl이 없어 끝난 시작 기록이 계속 쌓였다).
          ttl: at + DISCONNECT_INTERACTION_TTL_SECONDS + DEFAULT_CLOCK_SKEW_SECONDS,
        },
        ConditionExpression: "attribute_not_exists(#pk)",
        ExpressionAttributeNames: { "#pk": "pk" },
      }));
    } catch (err) {
      if (err?.name === "ConditionalCheckFailedException") return startUnavailable(headers, returnUrl);
      return startUnavailable(headers, returnUrl);
    }
    // 303: FE 복귀. fragment에만 값을 싣는다(query 금지: 서버 로그와 Referer에 남지 않게 한다).
    const fragment = new URLSearchParams({ interactionUid: uid, bindingHash: bindingHash(secret, uid) }).toString();
    return { statusCode: 303, headers: REDIRECT_HEADERS(`${returnUrl}#${fragment}`), cookies: reuse ? [] : [bindCookieHeader(secret)], body: "" };
  };
}

/**
 * 해제 소비 핸들러.
 * @param {object} deps
 * @param {{client: object, commands: object, tableName: string}} deps.store interaction 레코드 조회·삭제 저장소
 * @param {{consume: Function}} deps.handoff createDisconnectHandoffConsumer 결과(bindingHash·clientId 조건)
 * @param {{consume: Function}} deps.service createDisconnectService 결과
 * @param {(accountId: string) => boolean} deps.accountAllowed 해제를 처리할 계정인지(parseDisconnectAllowlist 결과). 필수다
 * @param {() => number} deps.now 시계(초)
 * @param {(rec: {event: string}) => void} [deps.log] 거부 사유 기록. 고정 코드만 넘긴다
 */
export function createDisconnectConsume({ client, commands, tableName, handoff, service, accountAllowed, now, log = (rec) => console.log(JSON.stringify(rec)) }) {
  if (!client || typeof client.send !== "function" || typeof tableName !== "string" || tableName === "") throw new Error("해제 소비 저장소가 없다");
  if (!handoff || typeof handoff.consume !== "function") throw new Error("해제 핸드오프 소비자 주입이 없다");
  if (!service || typeof service.consume !== "function") throw new Error("해제 서비스 주입이 없다");
  if (typeof accountAllowed !== "function") throw new Error("해제 허용 계정 판정 주입이 없다");
  const forbidden = () => json(403, { error: "disconnect_denied" });
  return async function disconnectConsume({ method, body, headers }) {
    if (method !== "POST") return json(405, { error: "method_not_allowed" });
    let input;
    try {
      input = JSON.parse(String(body ?? ""));
    } catch {
      return json(400, { error: "invalid_request" });
    }
    if (!input || typeof input !== "object" || !wellFormedField(input.interactionUid) || typeof input.nonce !== "string" || !NONCE_RE.test(input.nonce)) {
      return json(400, { error: "invalid_request" });
    }
    const cookie = readCookie(headers, BIND_COOKIE_NAME);
    if (!isWellFormedBindCookie(cookie)) return forbidden(); // 쿠키 없음·형식 오류: 핸드오프 미소비

    let rec;
    try {
      const out = await client.send(new commands.GetCommand({
        TableName: tableName, Key: { pk: `${DISCONNECT_INTERACTION_PREFIX}${input.interactionUid}` }, ConsistentRead: true,
      }));
      rec = out?.Item;
    } catch (err) {
      if (err instanceof StorageUnavailableError) return unavailable();
      return unavailable();
    }
    if (!rec || rec.purpose !== "disconnect" || typeof rec.expiresAt !== "number" || rec.expiresAt <= now()) return forbidden();
    if (!matchesStoredBindSecret(cookie, rec.bindSecretHash)) return forbidden();

    const bh = bindingHash(cookie, input.interactionUid);
    let h;
    try {
      h = await handoff.consume({ nonce: input.nonce, bindingHash: bh, clientId: rec.clientId });
    } catch (err) {
      if (err instanceof StorageUnavailableError) return unavailable();
      return unavailable();
    }
    // 핸드오프 값과 interaction 값이 다르면 거부한다(핸드오프는 이미 소비됐다. 재사용할 수 없다).
    if (!h?.ok || h.clientId !== rec.clientId || h.disconnectKey !== rec.disconnectKey || typeof h.accountId !== "string") return forbidden();
    // 허용 계정만 처리한다. 해제 서비스가 첫 쓰기이므로 그 앞에서 막는다. 일시 오류와 같은 응답을 내고 쿠키는 지우지 않는다.
    // 응답만으로는 저장소 장애와 구분되지 않으므로 고정 코드를 로그에 남긴다. 계정·해시·nonce는 넣지 않는다.
    if (accountAllowed(h.accountId) !== true) {
      try { log({ event: "disconnect_account_not_allowed" }); } catch { /* 기록 실패가 거부 응답을 바꾸지 않는다 */ }
      return unavailable();
    }

    let r;
    try {
      r = await service.consume({ accountId: h.accountId, clientId: h.clientId, disconnectKey: h.disconnectKey });
    } catch (err) {
      if (err instanceof StorageUnavailableError) return unavailable();
      return unavailable();
    }
    try {
      await client.send(new commands.DeleteCommand({ TableName: tableName, Key: { pk: `${DISCONNECT_INTERACTION_PREFIX}${input.interactionUid}` } }));
    } catch {
      // 삭제 실패는 조회 시 만료·소비로 막힌다(핸드오프는 이미 1회 소비됐다). 응답은 그대로 낸다.
    }
    // newerConnection은 true일 때만 낸다(MINOR-A: 해제 뒤 새로 연결된 것이 남아 있어 완료가 아니다). 그 밖의 응답 모양은 그대로다.
    return json(200, r.newerConnection === true ? { status: r.status, disconnectId: r.disconnectId, newerConnection: true } : { status: r.status, disconnectId: r.disconnectId }, [clearBindCookieHeader()]);
  };
}
