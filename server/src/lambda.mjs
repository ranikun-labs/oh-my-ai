// 람다 함수 URL 연결부 (RPL-292 4단계 준비). 전송만 바꾼다. 검사는 request-guard.mjs, MCP 서버는 app.mjs를 그대로 쓴다.
//
// 입력: 함수 URL 이벤트 (payload format 2.0). 헤더 키는 소문자이고, 같은 헤더가 여러 개면 쉼표로 합쳐져 온다.
// 출력: { statusCode, headers, body } (body는 문자열).
// 배포는 하지 않는다. 이 파일은 로컬 테스트로만 검증한다 (실제 함수 URL 검증은 NOT_RUN).
//
// 설정 (환경변수, 모듈 로드 시 한 번 읽는다):
//   REMOTE_HARNESS_PILOT_TOKEN: 고정 토큰 (Bearer)
//   REMOTE_HARNESS_ALLOWED_HOSTS: 쉼표로 구분한 허용 호스트명 (함수 URL 호스트)
//
// fail closed 판단 (throw 하지 않는다):
//   설정이 불완전하면(토큰 없음·빈 값, 허용 호스트 없음·빈 값, 루프백만 허용, 잘못된 항목) 모듈 로드를 던져 실패시키지 않는다.
//   람다는 init 실패를 요청마다 다시 시도하므로 비용과 로그가 늘어난다. 대신 handler가 모든 요청에 고정 500을 돌려준다.
//   설정값은 응답·로그에 넣지 않는다. 루프백만 허용한 구성은 함수 URL에서 의미가 없으므로 거부한다.
//
// 인스턴스 상태: guard(한도 카운터)와 techHiveGate(동시 실행 슬롯)는 인스턴스마다 하나씩 만든다. 요청마다 새로 만들지 않는다.
// 콜드 스타트 (RPL-547): MCP SDK·도구·토큰 검증기 모듈은 정적으로 읽지 않는다. 검사만으로 끝나는 응답(401·403·404·405·PRM)은
// 이 모듈들이 필요 없다. Lambda에서는 함수가 뜰 때(INIT) 미리 읽고(oauth/init-warmup.mjs), 못 읽었으면 필요한 첫 요청이 다시 읽는다.
// MCP 서버와 transport는 요청마다 새로 만들고 끝나면 닫는다 (stateless, http.mjs와 같다).
import { createRequestGuard, LOOPBACK_HOSTNAMES, MAX_BODY_BYTES, MCP_PATH } from "./request-guard.mjs";
import { createAuthFailureLimiter } from "./auth-failure-limit.mjs";
import { protectedResourceBodyFromEnv } from "../oauth/protected-resource.mjs";
import { warmUpInInit } from "../oauth/init-warmup.mjs";
import { readVerifierEnv } from "../oauth/verifier-env.mjs";
import { logRefusal, mcpReasonCode, MCP_TOKEN_EVENT } from "../oauth/refusal-log.mjs";
import { logHubFailure, logHubPrepareFailure, readDocumentHubConfig } from "./document-hub-switch.mjs";
import { readOpenAiChallenge } from "./openai-apps-challenge.mjs";

export const TOKEN_ENV = "REMOTE_HARNESS_PILOT_TOKEN";
export const ALLOWED_HOSTS_ENV = "REMOTE_HARNESS_ALLOWED_HOSTS";
const MISCONFIGURED_MESSAGE = "서버 설정이 올바르지 않습니다.";
const INTERNAL_MESSAGE = "서버 내부 오류";
/** 허브가 답하지 않아도 오류 안내를 만들어 보낼 시간(ms). 함수 제한 시간에서 남겨 둔다. */
const REPLY_RESERVE_MS = 1000;
// Web transport가 읽는 요청 헤더만 옮긴다. authorization은 transport가 쓰지 않으므로 넘기지 않는다.
const FORWARDED_REQUEST_HEADERS = ["content-type", "accept", "mcp-protocol-version", "mcp-session-id", "last-event-id"];

function jsonResponse(statusCode, payload, extraHeaders = {}) {
  return {
    statusCode,
    headers: { "Content-Type": "application/json", ...extraHeaders, "Cache-Control": "no-store" },
    body: JSON.stringify(payload),
  };
}

function rpcError(statusCode, code, message, extraHeaders = {}) {
  return jsonResponse(statusCode, { jsonrpc: "2.0", error: { code, message }, id: null }, extraHeaders);
}

/** 쉼표 목록을 호스트명 배열로 바꾼다. 빈 항목은 버린다. 값이 없으면 []. */
function parseAllowedHosts(raw) {
  if (typeof raw !== "string") return [];
  return raw.split(",").map(entry => entry.trim()).filter(entry => entry.length > 0);
}

/** OAuth MCP 인증 기능 플래그(RPL-448 §2). 기본은 끔. on/true/1만 켠다. 그 밖의 값은 끈 상태(기존 고정 토큰 경로)다. */
export const OAUTH_FLAG_ENV = "OAUTH_MCP_AUTH";
/** 401 WWW-Authenticate에 넣을 PRM URL. OAuth 진입점이 서빙하는 주소다. 켠 상태에서 비어 있으면 fail closed. */
export const PRM_URL_ENV = "OAUTH_RESOURCE_METADATA_URL";
const OAUTH_FLAG_ON = new Set(["on", "true", "1"]);

export function isOAuthMcpAuthEnabled(env) {
  return OAUTH_FLAG_ON.has(String(env[OAUTH_FLAG_ENV] ?? "").trim().toLowerCase());
}

function isValidPrmUrl(raw) {
  if (typeof raw !== "string" || raw === "") return false;
  try {
    const url = new URL(raw);
    return url.protocol === "https:" && url.username === "" && url.password === "";
  } catch {
    return false;
  }
}

/** 설정이 안전하면 검사기를, 아니면 null을 돌려준다. 어떤 설정값도 밖으로 내보내지 않는다. */
function buildGuard(env, requestLimit, oauthMode, servesProtectedResource, openaiChallenge) {
  const hosts = parseAllowedHosts(env[ALLOWED_HOSTS_ENV]);
  const nonLoopbackHosts = hosts.filter(name => !LOOPBACK_HOSTNAMES.has(name.toLowerCase()));
  if (nonLoopbackHosts.length === 0) return null;
  if (oauthMode) {
    // OAuth 모드: 토큰 검사는 verifyAccess가 맡는다. 고정 토큰은 읽지 않는다.
    try {
      return createRequestGuard({ allowedHosts: hosts, externalAuth: true, requestLimit, servesProtectedResource, openaiChallenge });
    } catch {
      return null;
    }
  }
  const token = env[TOKEN_ENV];
  if (typeof token !== "string" || token.length === 0) return null;
  try {
    return createRequestGuard({ allowedHosts: hosts, pilotToken: token, requestLimit, openaiChallenge });
  } catch {
    return null; // 잘못된 항목(포트·경로 포함 등)도 fail closed
  }
}

/**
 * OAuth Bearer 토큰을 검증한다. 실패 응답에는 사유를 넣지 않는다.
 * 401은 WWW-Authenticate의 resource_metadata로 PRM을 알린다. 저장소 오류는 503 StorageUnavailable이다.
 */
async function authorizeOAuth(headers, oauth, sourceIp) {
  const match = typeof headers.authorization === "string" ? /^bearer\s+(\S+)\s*$/i.exec(headers.authorization) : null;
  const challenge = { "WWW-Authenticate": `Bearer resource_metadata="${oauth.prmUrl}"` };
  if (!match) {
    logRefusal(MCP_TOKEN_EVENT, "token_missing");
    return { ok: false, response: rpcError(401, -32001, "인증이 필요합니다.", challenge) };
  }
  // 인증 실패가 많은 IP는 저장소를 읽기 전에 막는다(인스턴스 메모리 한도, 성공은 세지 않는다).
  if (oauth.authFailures.isLimited(sourceIp)) {
    return { ok: false, response: rpcError(429, -32002, "인증 실패가 많아 잠시 후 다시 시도해 주세요.", { "Retry-After": "60" }) };
  }
  let verdict;
  try {
    verdict = await oauth.verifyAccess(match[1]);
  } catch (err) {
    if (err instanceof VerifierUnavailableError) return { ok: false, response: rpcError(500, -32603, MISCONFIGURED_MESSAGE) };
    verdict = { ok: false, status: 503 };
  }
  // 검증된 accountId가 비어 있으면 허용하지 않는다(사용자 격리의 전제).
  if (verdict?.ok === true && typeof verdict.accountId === "string" && verdict.accountId.trim() !== "") {
    return { ok: true, auth: { accountId: verdict.accountId, clientId: verdict.clientId, grantId: verdict.grantId, scope: verdict.scope } };
  }
  if (verdict?.status === 503) {
    return { ok: false, response: jsonResponse(503, { error: "StorageUnavailable", error_description: "저장소가 일시적으로 응답하지 않는다." }, { "Retry-After": "5" }) };
  }
  oauth.authFailures.recordFailure(sourceIp);
  logRefusal(MCP_TOKEN_EVENT, mcpReasonCode(verdict?.reason));
  return { ok: false, response: rpcError(401, -32001, "인증이 필요합니다.", challenge) };
}

/** 검증기 모듈을 준비하지 못했다(설정·패키지 문제). 저장소 오류(503)와 달리 서버 설정 오류(500)로 닫는다. */
class VerifierUnavailableError extends Error {}

/** OpenAI 소유 확인 응답(RPL-605). text/plain 그대로 돌려준다. HEAD는 본문 없이 같은 헤더만 준다. 값은 로그에 넣지 않는다. */
function openAiChallengeResponse(value, method) {
  return {
    statusCode: 200,
    headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
    body: method === "HEAD" ? "" : value,
  };
}

/** 한 번만 실행하고 결과를 재사용한다. 실패는 남기지 않아 다음 요청이 다시 시도한다. */
function once(load) {
  let pending = null;
  return () => {
    pending ??= load().catch((err) => { pending = null; throw err; });
    return pending;
  };
}

/** MCP 처리 모듈. 동시 실행 슬롯(gate)은 여기서 한 번 만들어 인스턴스마다 하나를 유지한다. */
async function loadMcpRuntime(documentHubConfig, loadLambdaSdk) {
  const [{ WebStandardStreamableHTTPServerTransport }, { createMcpServer }, { createTechHiveGate }, documentHub] = await Promise.all([
    import("@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js"),
    import("./app.mjs"),
    import("./tools/tech-hive-check.mjs"),
    documentHubConfig === null ? null : loadDocumentHub(documentHubConfig, loadLambdaSdk),
  ]);
  return { Transport: WebStandardStreamableHTTPServerTransport, createMcpServer, techHiveGate: createTechHiveGate(), documentHub };
}

/** 문서 허브 도구(RPL-633). 준비하지 못하면 이 도구들만 빼고 나머지는 그대로 쓴다. 이용자 정보는 여기에 두지 않는다. */
async function loadDocumentHub({ functionName, crud }, loadLambdaSdk) {
  try {
    const [{ createDocumentHubHandlers, documentHubToolDefinitions }, { createLambdaHub }] = await Promise.all([
      import("../document-hub/tools.mjs"),
      import("../document-hub/lambda-hub.mjs"),
    ]);
    const hub = await createLambdaHub({ functionName, loadLambdaSdk });
    return { definitions: documentHubToolDefinitions({ crud }), handlers: createDocumentHubHandlers({ hub, onHubFailure: logHubFailure }) };
  } catch {
    logHubPrepareFailure();
    return null;
  }
}

/** 허브 호출에 쓸 수 있는 남은 시간을 돌려주는 함수. 실행 환경이 알려 주지 않으면 undefined다(처리기의 기본 한도를 쓴다). */
function remainingMsOf(context) {
  if (typeof context?.getRemainingTimeInMillis !== "function") return undefined;
  return () => context.getRemainingTimeInMillis() - REPLY_RESERVE_MS;
}

/** Content-Length를 정수로 바꾼다. 숫자가 아니면 undefined (실제 바이트 검사가 맡는다). */
function contentLengthOf(headers) {
  const raw = headers["content-length"];
  if (typeof raw !== "string" || !/^\d+$/.test(raw)) return undefined;
  return Number(raw);
}

/** 본문을 바이트로 디코딩한다. 실제 크기는 이 바이트 길이로 잰다. */
function decodeBody(event) {
  const body = typeof event.body === "string" ? event.body : "";
  return event.isBase64Encoded === true ? Buffer.from(body, "base64") : Buffer.from(body, "utf8");
}

function responseHeadersOf(headers) {
  const out = {};
  headers.forEach((value, key) => { out[key] = value; }); // 여러 값은 쉼표로 합쳐진다 (함수 URL 형식과 같다)
  return out;
}

/** PRM 문서 응답. 인증 없이 읽는다. 문서는 설정에서 만들어 두므로 요청마다 다시 만들지 않는다. */
function protectedResourceResponse(prmBody) {
  if (typeof prmBody !== "string") return jsonResponse(404, { error: "not_found", error_description: "경로가 없습니다." });
  return { statusCode: 200, headers: { "Content-Type": "application/json", "Cache-Control": "public, max-age=3600" }, body: prmBody };
}

async function handleEvent(event, context, guard, serverOptions, oauth, prmBody, mcpRuntime) {
  const headers = event.headers ?? {};
  const http = event.requestContext?.http ?? {};
  const verdict = guard.check({
    host: headers.host,
    origin: headers.origin,
    authorization: headers.authorization,
    contentLength: contentLengthOf(headers),
    sourceIp: http.sourceIp,
    path: event.rawPath,
    method: http.method,
  });
  if (!verdict.ok) return rpcError(verdict.status, verdict.code, verdict.message, verdict.headers);
  if (verdict.protectedResource === true) return protectedResourceResponse(prmBody);
  if (typeof verdict.openaiChallenge === "string") return openAiChallengeResponse(verdict.openaiChallenge, http.method);

  let requestOptions = serverOptions;
  if (oauth !== null) {
    // OAuth 모드: 인증 실패는 한도 카운터를 건드리지 않는다(고정 토큰 경로와 같다). 인증된 뒤에 본문을 읽고 계정별로 센다 (RPL-667).
    const authorized = await authorizeOAuth(headers, oauth, http.sourceIp);
    if (!authorized.ok) return authorized.response;
    requestOptions = { ...serverOptions, auth: authorized.auth };
  }

  // 검사를 통과한 요청만 본문을 디코딩한다.
  const bodyBytes = decodeBody(event);
  if (bodyBytes.length > MAX_BODY_BYTES) return rpcError(413, -32600, "요청 본문이 256 KB를 넘습니다.");

  let parsed;
  try {
    parsed = JSON.parse(bodyBytes.toString("utf8"));
  } catch {
    return rpcError(400, -32700, "JSON을 읽을 수 없습니다.");
  }

  if (oauth !== null) {
    // 묶음(JSON 배열)은 담긴 메시지 수만큼 센다. 빈 배열과 단일 요청은 1회로 센다.
    const count = Array.isArray(parsed) ? Math.max(1, parsed.length) : 1;
    const limited = guard.admitAccount({ accountId: requestOptions.auth.accountId, count });
    if (!limited.ok) return rpcError(limited.status, limited.code, limited.message, limited.headers);
    oauth.onAuthenticated?.(requestOptions.auth);
  }

  const forwarded = {};
  for (const name of FORWARDED_REQUEST_HEADERS) {
    if (headers[name] !== undefined) forwarded[name] = headers[name];
  }
  const query = event.rawQueryString ? `?${event.rawQueryString}` : "";
  const request = new Request(new URL(`${MCP_PATH}${query}`, "http://localhost"), {
    method: "POST",
    headers: forwarded,
    body: bodyBytes,
  });

  const { Transport, createMcpServer, techHiveGate, documentHub } = await mcpRuntime();
  // 계정(requestOptions.auth)은 이 요청에서만 쓰는 서버에 넣는다. 함께 쓰는 documentHub에는 넣지 않는다.
  const server = createMcpServer({ ...requestOptions, techHiveGate, documentHub, remainingMs: remainingMsOf(context) });
  const transport = new Transport({
    sessionIdGenerator: undefined, // stateless: Mcp-Session-Id를 발급하지 않는다
    enableJsonResponse: true,      // SSE 대신 JSON 한 번 응답
  });
  try {
    await server.connect(transport);
    const response = await transport.handleRequest(request, { parsedBody: parsed });
    const text = await response.text();
    return { statusCode: response.status, headers: { ...responseHeadersOf(response.headers), "Cache-Control": "no-store" }, body: text };
  } finally {
    await transport.close().catch(() => {});
    await server.close().catch(() => {});
  }
}

/**
 * 람다 handler를 만든다. env는 설정 환경변수 객체다 (테스트에서 주입한다).
 * options.requestLimit: 테스트용 한도 주입 (guard의 requestLimit과 같다). 생략하면 기본 한도다.
 */
export function createLambdaHandler(env = {}, options = {}) {
  const misconfigured = async () => rpcError(500, -32603, MISCONFIGURED_MESSAGE);
  // options.verifyAccess: OAuth 모드의 Opaque 토큰 검증기(verify-access.mjs). 배포 저장소 연결은 이 파일 밖에서 주입한다.
  // options.onAuthenticated: 검증된 인증 정보를 받는 훅(테스트·감사용). 토큰 원문은 넘기지 않는다.
  const oauthMode = isOAuthMcpAuthEnabled(env);
  let oauth = null;
  if (oauthMode) {
    // fail closed: 검증기나 PRM URL이 없으면 고정 토큰 경로로 돌아가지 않고 모든 요청을 500으로 닫는다.
    if (typeof options.verifyAccess !== "function" || !isValidPrmUrl(env[PRM_URL_ENV])) return misconfigured;
    oauth = {
      verifyAccess: options.verifyAccess,
      prmUrl: env[PRM_URL_ENV],
      onAuthenticated: options.onAuthenticated,
      authFailures: createAuthFailureLimiter(options.authFailureLimit ?? {}),
    };
  }
  // PRM 문서(RFC 9728)는 OAuth 모드에서 OAUTH_RESOURCE_ID·OAUTH_ISSUER가 올바를 때만 낸다. 그 밖에는 well-known 경로가 404다.
  const prmBody = oauthMode ? protectedResourceBodyFromEnv(env) : null;
  // OpenAI 소유 확인 값(RPL-605). 형식이 틀리거나 없으면 null이고, 그 경로만 404가 된다. 기동은 실패하지 않는다.
  const openaiChallenge = readOpenAiChallenge(env);
  const guard = buildGuard(env, options.requestLimit, oauthMode, prmBody !== null, openaiChallenge);
  if (guard === null) {
    // fail closed: 설정이 안전하지 않으면 모든 이벤트에 고정 500을 준다.
    return misconfigured;
  }
  const serverOptions = { env };
  // options.loadLambdaSdk: 시험용 주입점.
  const documentHubConfig = readDocumentHubConfig(env, { oauthMode });
  const mcpRuntime = once(() => loadMcpRuntime(documentHubConfig, options.loadLambdaSdk));
  const lambdaHandler = async (event, context) => {
    try {
      return await handleEvent(event ?? {}, context, guard, serverOptions, oauth, prmBody, mcpRuntime);
    } catch {
      // 예외 내용과 요청 본문·토큰은 응답에 넣지 않는다.
      return rpcError(500, -32603, INTERNAL_MESSAGE);
    }
  };
  lambdaHandler.prepare = () => Promise.all([mcpRuntime(), options.prepareVerifier?.()]); // 요청 없이 모듈만 미리 읽는다
  return lambdaHandler;
}

// 람다 진입점. 처음 호출될 때 process.env로 한 번만 만든다. OAuth 모드면 그때 검증기 설정을 검사하고, 잘못됐으면 500으로 닫힌다.
let defaultHandlerPromise;
const defaultHandler = () => (defaultHandlerPromise ??= buildDefaultHandler(process.env));
export const handler = (event, context) => defaultHandler().then((h) => h(event, context));

/**
 * 기본 handler를 만든다. 검증기 설정이 없거나 잘못됐으면 createLambdaHandler가 모든 요청을 500으로 닫는다.
 * 검증기 모듈(oidc-provider·AWS SDK)은 INIT 준비나 토큰이 있는 첫 요청이 읽는다. 읽지 못하면 그 요청을 500으로 닫는다(통과시키지 않는다).
 * loadVerifier: 시험용 주입점.
 */
export async function buildDefaultHandler(env, { loadVerifier = loadRuntimeVerifier } = {}) {
  if (!isOAuthMcpAuthEnabled(env)) return createLambdaHandler(env);
  if (readVerifierEnv(env) === null) return createLambdaHandler(env, {});
  const verifier = once(async () => {
    const verify = await loadVerifier(env).catch(() => null);
    if (typeof verify !== "function") throw new VerifierUnavailableError("검증기를 준비하지 못했다");
    return verify;
  });
  return createLambdaHandler(env, { verifyAccess: async (raw) => (await verifier())(raw), prepareVerifier: verifier });
}

async function loadRuntimeVerifier(env) {
  const { createRuntimeVerifier } = await import("../oauth/runtime-verifier.mjs");
  return createRuntimeVerifier(env);
}

// 설정이 틀린 handler에는 prepare가 없다(모든 요청이 500이므로 읽을 것이 없다).
await warmUpInInit(process.env, async () => (await defaultHandler()).prepare?.());
