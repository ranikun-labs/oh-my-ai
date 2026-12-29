// OAuth 전용 Lambda 진입점 (RPL-448 §1). 함수 URL 이벤트를 oidc-provider의 Node http 콜백에 넘기고 응답을 되돌린다.
//
// 처리 경로:
//   - /authorize, /token: oidc-provider (provider-config.mjs의 routes)
//   - /revoke: OAuth Lambda가 RFC 7009를 처리한다(토큰 1개 폐기, 동의 불변, #100 §10.2). provider-config의 revocation.enabled는 true다.
//              MCP Lambda는 /mcp 외 경로를 404로 거부하므로 /revoke는 MCP 쪽에서 닿지 않는다.
//   - /.well-known/oauth-authorization-server: oidc-provider가 AS 메타데이터를 낸다
//   - /.well-known/oauth-protected-resource: 이 파일이 PRM을 낸다. resource는 MCP URL과 정확히 같다
//   - /interaction/*: 로그인·동의 화면은 이 PR 범위 밖이다. interactionHandler 주입점만 두고, 없으면 503으로 닫는다
//
// 규칙:
//   - 저장소 스로틀·일시 오류(503)는 503 StorageUnavailable로 응답한다 (#419 규칙). 원문 오류는 넣지 않는다.
//   - 응답 목표는 10초 이내다. 저장소가 그보다 오래 걸리면 503 StorageUnavailable로 닫는다.
//   - AWS를 호출하지 않는다. 서비스 객체(createOAuthService 결과)는 호출자가 주입한다. 배포 연결은 NOT_RUN.
import { logHttpRefusal, runRefusalScope } from "./refusal-log.mjs";
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import { isOriginAllowed } from "../src/request-guard.mjs";
import { disconnectPageResponse, startRefusedHtmlResponse, wantsHtmlNavigation } from "./disconnect-page.mjs";
import { reconnectHtmlResponse, wantsHtml } from "./user-guide.mjs";
import { buildProtectedResourceMetadata } from "./protected-resource.mjs";

export const PRM_PATH = "/.well-known/oauth-protected-resource";
export const INTERACTION_PREFIX = "/interaction";
export const DISCONNECT_CONSUME_PATH = "/disconnect/consume";
export const DISCONNECT_START_PATH = "/disconnect/start";
// 로그인 콜백은 계약 고정 경로(loginCallbackPath)로 들어오며 interactionHandler로 보낸다.
export const STORAGE_UNAVAILABLE = "StorageUnavailable";
export const RESPONSE_DEADLINE_MS = 9000; // 10초 목표에 1초 여유
export const MAX_OAUTH_BODY_BYTES = 64 * 1024;
export const MCP_SCOPE = "mcp:read";

// PRM 생성은 oauth/protected-resource.mjs 한 곳에 둔다(MCP 호스트와 OAuth 호스트가 같은 문서를 만든다, RPL-446).
export { buildProtectedResourceMetadata };

function jsonResult(statusCode, payload, extraHeaders = {}) {
  return {
    statusCode,
    headers: { "content-type": "application/json", "cache-control": "no-store", "referrer-policy": "no-referrer", ...extraHeaders },
    body: JSON.stringify(payload),
  };
}

function storageUnavailable() {
  return jsonResult(503, { error: STORAGE_UNAVAILABLE, error_description: "저장소가 일시적으로 응답하지 않는다. 잠시 후 다시 시도한다." }, { "retry-after": "5" });
}

/** oidc-provider의 Node 콜백을 함수 URL 이벤트로 호출하고 {statusCode, headers, cookies, body}를 돌려준다. */
function invokeCallback(callback, { method, url, headers, bodyBuffer, sourceIp }) {
  return new Promise((resolve, reject) => {
    // oidc-provider(koa)가 읽는 소켓 속성. 함수 URL은 TLS 뒤에 있으므로 encrypted=true다(secure 쿠키 설정에 필요).
    const socket = new EventEmitter();
    Object.assign(socket, { encrypted: true, remoteAddress: sourceIp, writable: true, destroyed: false });

    const req = new Readable({ read() {} });
    if (bodyBuffer.length > 0) req.push(bodyBuffer);
    req.push(null);
    // koa(type-is)는 content-length나 transfer-encoding이 있어야 본문이 있다고 본다. 실제 길이로 맞춘다.
    const reqHeaders = { ...headers };
    delete reqHeaders["content-length"];
    if (bodyBuffer.length > 0) reqHeaders["content-length"] = String(bodyBuffer.length);
    Object.assign(req, { method, url, headers: reqHeaders, socket, connection: socket });

    const res = new EventEmitter();
    const outHeaders = new Map(); // 소문자 이름 -> [원래 이름, 값]
    const chunks = [];
    let settled = false;
    Object.assign(res, { socket, statusCode: 200, statusMessage: "", headersSent: false, finished: false, writableEnded: false });
    res.setHeader = (name, value) => { outHeaders.set(String(name).toLowerCase(), [String(name), value]); return res; };
    res.getHeader = (name) => outHeaders.get(String(name).toLowerCase())?.[1];
    res.getHeaders = () => Object.fromEntries([...outHeaders].map(([k, [, v]]) => [k, v]));
    res.getHeaderNames = () => [...outHeaders.keys()];
    res.hasHeader = (name) => outHeaders.has(String(name).toLowerCase());
    res.removeHeader = (name) => { outHeaders.delete(String(name).toLowerCase()); };
    res.writeHead = (code, ...rest) => {
      res.statusCode = code;
      const extra = rest.find((x) => x && typeof x === "object");
      if (extra) for (const [k, v] of Object.entries(extra)) res.setHeader(k, v);
      res.headersSent = true;
      return res;
    };
    res.write = (chunk) => { if (chunk !== undefined && chunk !== null) chunks.push(Buffer.from(chunk)); res.headersSent = true; return true; };
    res.end = (chunk) => {
      if (res.finished) return res;
      if (chunk !== undefined && chunk !== null) chunks.push(Buffer.from(chunk));
      res.finished = true;
      res.writableEnded = true;
      res.headersSent = true;
      const pairs = [...outHeaders.values()];
      const cookies = pairs.filter(([n]) => n.toLowerCase() === "set-cookie").flatMap(([, v]) => (Array.isArray(v) ? v : [v]));
      const plain = Object.fromEntries(pairs.filter(([n]) => n.toLowerCase() !== "set-cookie").map(([n, v]) => [n.toLowerCase(), String(v)]));
      plain["cache-control"] ??= "no-store";
      if (!settled) {
        settled = true;
        res.emit("finish");
        resolve({ statusCode: res.statusCode, headers: plain, cookies, body: Buffer.concat(chunks).toString("utf8") });
      }
      return res;
    };

    try {
      const out = callback(req, res);
      if (out && typeof out.then === "function") out.catch(reject);
    } catch (err) {
      reject(err);
    }
  });
}

function withDeadline(promise, ms, onTimeout) {
  let timer;
  const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve(onTimeout()), ms); });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function decodeBody(event) {
  const raw = typeof event.body === "string" ? event.body : "";
  return event.isBase64Encoded === true ? Buffer.from(raw, "base64") : Buffer.from(raw, "utf8");
}

/** 이벤트에서 메서드·경로·소문자 헤더를 읽는다. */
function readRequest(event) {
  const http = event.requestContext?.http ?? {};
  return {
    http,
    method: String(http.method ?? "GET").toUpperCase(),
    path: typeof event.rawPath === "string" && event.rawPath !== "" ? event.rawPath : "/",
    headers: Object.fromEntries(Object.entries(event.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v])),
  };
}

/** Origin 거부 응답. 브라우저가 직접 연 요청에는 재연결 안내 화면을, 그 밖에는 기존 JSON을 준다(RPL-447 2차). */
function originDenied(headers) {
  if (wantsHtml(headers)) return reconnectHtmlResponse(403);
  return jsonResult(403, { error: "origin_not_allowed", error_description: "허용되지 않은 Origin이어서 거부합니다." });
}

function prmResult(method, prm) {
  if (method !== "GET") return jsonResult(405, { error: "method_not_allowed" });
  return jsonResult(200, prm);
}

/**
 * PRM 요청만 서비스 조립 없이 답한다 (RPL-547). PRM 경로가 아니면 null이다.
 * Origin·메서드 검사와 응답은 아래 전체 핸들러와 같은 함수를 쓴다.
 */
export function answerProtectedResource(event, { issuer, resourceId, documentScopes }) {
  const { method, path, headers } = readRequest(event ?? {});
  if (path !== PRM_PATH) return null;
  if (!isOriginAllowed(headers.origin, [])) return originDenied(headers);
  return prmResult(method, buildProtectedResourceMetadata({ resourceId, issuer, documentScopes }));
}

/**
 * OAuth 진입점 핸들러를 만든다.
 * @param {object} options
 * @param {{callback: (req, res) => any}} options.service createOAuthService 결과 (handler.mjs)
 * @param {string} options.issuer 발급자 URL (PRM의 authorization_servers에 쓴다)
 * @param {string} options.resourceId MCP 리소스 식별자 (MCP URL과 정확히 같다)
 * @param {(ctx: {method: string, path: string, query: string, headers: object, body: Buffer, sourceIp: string}) => Promise<{statusCode: number, headers?: object, body?: string}>} [options.interactionHandler]
 *   로그인·동의 연결점(Identity Bridge, Lane B). 생략하면 503 LoginUnavailable로 닫는다.
 * @param {(input: {method: string, query: string, headers: object}) => Promise<object>} [options.disconnectStart]
 *   해제 시작(disconnect-flow.mjs). 생략하면 503이다.
 * @param {(input: {method: string, body: string, headers: object}) => Promise<object>} [options.disconnectConsume]
 *   해제 소비(disconnect-flow.mjs). 생략하면 503이다.
 * @param {string} [options.disconnectReturnUrl] 완료 페이지의 "다시 시도" 링크 목적지(OAUTH_DISCONNECT_RETURN_URL). 설정값만 쓴다.
 * @param {string} [options.disconnectOrigin] OAuth 호스트 origin(OAUTH_ORIGIN). POST /disconnect/consume은 Origin이 이 값과 정확히 같을 때만 허용한다.
 * @param {boolean} [options.documentScopes] 문서 권한 스위치(RPL-633, 기본 꺼짐)
 * @param {number} [options.deadlineMs]
 */
export function createOAuthLambdaHandler(options) {
  const { service, issuer, resourceId, documentScopes, interactionHandler, disconnectStart, disconnectConsume, disconnectOrigin, disconnectReturnUrl, interactionPrefix = INTERACTION_PREFIX, loginCallbackPath, deadlineMs = RESPONSE_DEADLINE_MS } = options ?? {};
  if (!service || typeof service.callback !== "function") throw new Error("OAuth 서비스 객체가 없다");
  if (typeof issuer !== "string" || issuer === "") throw new Error("issuer가 없다");
  if (typeof resourceId !== "string" || resourceId === "") throw new Error("resourceId가 없다");
  const prm = buildProtectedResourceMetadata({ resourceId, issuer, documentScopes });

  const handleOAuthRequest = async function handleOAuthRequest(event = {}) {
    const { http, method, path, headers } = readRequest(event);
    const query = event.rawQueryString ? `?${event.rawQueryString}` : "";
    // Origin 판정. 기본은 MCP 요청 검사와 같다(request-guard.isOriginAllowed, 허용 목록 없음: Origin이 있으면 거부).
    // 예외: POST /disconnect/consume은 Origin이 OAUTH_ORIGIN(disconnectOrigin)과 정확히 같을 때만 허용한다. 없거나 다르면 403이다.
    // CORS 헤더는 내보내지 않는다.
    const isDisconnectPost = path === DISCONNECT_CONSUME_PATH && method === "POST";
    const originOk = isDisconnectPost
      ? typeof disconnectOrigin === "string" && disconnectOrigin !== "" && headers.origin === disconnectOrigin
      : isOriginAllowed(headers.origin, []);
    if (!originOk) return originDenied(headers);
    // 로그인 쿠키: 함수 URL은 쿠키를 event.cookies 배열로 따로 준다. provider는 cookie 헤더만 읽으므로 한 줄로 합친다.
    if (Array.isArray(event.cookies) && event.cookies.length > 0) {
      headers.cookie = [headers.cookie, ...event.cookies].filter((v) => typeof v === "string" && v !== "").join("; ");
    }
    const sourceIp = http.sourceIp;

    if (path === PRM_PATH) return prmResult(method, prm);

    const bodyBuffer = decodeBody(event);
    if (bodyBuffer.length > MAX_OAUTH_BODY_BYTES) return jsonResult(413, { error: "payload_too_large" });

    if (path === DISCONNECT_CONSUME_PATH && method === "GET") {
      // 해제 완료 페이지: 정적 HTML. 해제 처리 경로가 꺼져 있으면 페이지도 열지 않는다.
      if (typeof disconnectConsume !== "function") return jsonResult(503, { error: "DisconnectUnavailable", error_description: "연결 해제 소비가 아직 열려 있지 않다." });
      return { ...disconnectPageResponse({ returnUrl: disconnectReturnUrl }), isBase64Encoded: false };
    }
    if (path === DISCONNECT_START_PATH) {
      // 해제 시작: 해제 interaction과 bind 쿠키를 만들고 bindingHash·interactionUid만 낸다. 기능이 꺼져 있으면 503이다.
      if (typeof disconnectStart !== "function") {
        // 기능이 꺼진 503도 최상위 이동이면 안내 HTML을 낸다(RPL-644). 그 밖은 JSON 그대로다.
        if (wantsHtmlNavigation(headers)) return { ...startRefusedHtmlResponse({ returnUrl: disconnectReturnUrl }), isBase64Encoded: false };
        return jsonResult(503, { error: "DisconnectUnavailable", error_description: "연결 해제 시작이 아직 열려 있지 않다." });
      }
      const r = await withDeadline(Promise.resolve(disconnectStart({ method, query, headers })), deadlineMs, () => storageUnavailable());
      return { statusCode: r.statusCode, headers: r.headers, cookies: r.cookies ?? [], body: r.body, isBase64Encoded: false };
    }
    if (path === DISCONNECT_CONSUME_PATH) {
      // 해제 소비: 쿠키·핸드오프 검증은 핸들러가 맡는다. 본문의 clientId·accountId 등은 쓰지 않는다.
      if (typeof disconnectConsume !== "function") return jsonResult(503, { error: "DisconnectUnavailable", error_description: "연결 해제 소비가 아직 열려 있지 않다." });
      const r = await withDeadline(Promise.resolve(disconnectConsume({ method, body: bodyBuffer.toString("utf8"), headers })), deadlineMs, () => storageUnavailable());
      return { statusCode: r.statusCode, headers: r.headers, cookies: r.cookies ?? [], body: r.body, isBase64Encoded: false };
    }

    if (path === interactionPrefix || path.startsWith(`${interactionPrefix}/`) || (typeof loginCallbackPath === "string" && path === loginCallbackPath)) {
      if (typeof interactionHandler !== "function") {
        return jsonResult(503, { error: "LoginUnavailable", error_description: "로그인 연결이 아직 없다." });
      }
      try {
        // invokeNode: provider(interactionDetails·interactionFinished)를 Node req·res로 호출하는 주입점. 쿠키·헤더는 이 요청의 것을 쓴다.
        // 반환 값이 있는 호출(interactionDetails)은 fn의 결과를 value로 돌려주고 응답을 직접 끝낸다. 응답을 쓰는 호출(interactionFinished)은 그 응답을 그대로 돌려준다.
        const invokeNode = (fn) => {
          let value;
          return invokeCallback(async (req, res) => {
            value = await fn(req, res);
            if (!res.finished) res.end();
          }, { method, url: `${path}${query}`, headers, bodyBuffer, sourceIp }).then((r) => ({ ...r, value }));
        };
        const r = await withDeadline(
          Promise.resolve(interactionHandler({ method, path, query, headers, body: bodyBuffer, sourceIp, invokeNode })),
          deadlineMs,
          () => storageUnavailable(),
        );
        // 민감 응답(로그인·동의·콜백)은 캐시와 Referer 누출을 막는다(계약 §10.2 민감 응답 캐시 금지).
        return { statusCode: r.statusCode, headers: { "cache-control": "no-store", "referrer-policy": "no-referrer", ...(r.headers ?? {}) }, cookies: r.cookies ?? [], body: r.body ?? "" };
      } catch {
        return jsonResult(500, { error: "server_error" });
      }
    }

    try {
      const result = await withDeadline(
        invokeCallback(service.callback, { method, url: `${path}${query}`, headers, bodyBuffer, sourceIp }),
        deadlineMs,
        () => storageUnavailable(),
      );
      // 저장소 스로틀·일시 오류는 provider가 503으로 낸다. 본문은 계약 형식으로 바꾼다 (#419 규칙).
      if (result.statusCode === 503) return storageUnavailable();
      return { statusCode: result.statusCode, headers: result.headers, cookies: result.cookies, body: result.body, isBase64Encoded: false };
    } catch {
      // 예외 내용·요청 본문·토큰은 응답에 넣지 않는다.
      return jsonResult(500, { error: "server_error" });
    }
  };

  return async function oauthLambdaHandler(event = {}) {
    // 요청마다 거절 사유 범위를 연다. 상세 사유가 남으면 라이브러리 이벤트(grant.error)는 같은 요청에서 추가 줄을 쓰지 않는다.
    // 4xx 한 줄도 같은 범위에서 쓴다(/authorize 거절의 오류 코드를 범위에서 읽는다, RPL-605).
    return runRefusalScope(async () => {
      const response = await handleOAuthRequest(event);
      try {
        if (response && typeof response === "object") logHttpRefusal(response.statusCode, event?.rawPath ?? "/", response.body, { loginCallbackPath });
      } catch {
        // 로그 실패가 응답을 바꾸지 않는다.
      }
      return response;
    });
  };
}
