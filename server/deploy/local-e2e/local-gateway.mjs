#!/usr/bin/env node
// 로컬 통합 E2E 게이트웨이 (RPL-547). 하나의 로컬 HTTPS 포트에서 Host 헤더로 네 곳을 나눈다.
//   api.devai.ranikunlabs.com    -> Identity(LocalApiGatewayShim, 실제 StreamLambdaHandler)   [HTTP 프록시]
//   oauth.devai.ranikunlabs.com  -> oh-my-ai OAuth Lambda 핸들러(lambda-handler.mjs와 같은 조립 경로)
//   mcp.devai.ranikunlabs.com    -> oh-my-ai MCP Lambda 핸들러(src/lambda.mjs, OAuth Bearer 모드)
//   devai.ranikunlabs.com        -> FE 개발 서버  (가정: 실제 DEV FE 도메인은 UNKNOWN. 로컬에서만 쓰는 자리 이름이다)
// 호스트 이름은 FE와 서버 코드가 고정값으로 검사하므로(FE origin.ts APPROVED_BETA_API_ORIGIN·MCP_HOST_ALLOWLIST,
// OAuth issuer는 https만 허용) 코드를 고치지 않으려고 같은 이름을 쓰되, DNS가 아니라 클라이언트 쪽 매핑으로 로컬을 가리킨다.
// 이 이름들은 실제 DEV와 접속하지 않는다. 자체 서명 인증서는 실행 시 만든다(커밋하지 않는다).
//
// DEV와 다른 점(README 참고): 실제 Lambda Function URL이 아니라 같은 모양(payload 2.0)의 이벤트를 만들어 핸들러에 직접 넘긴다.
// SSM 대신 실행 시 생성한 키를 getParameter로 주입한다(DynamoDB는 실제 DynamoDB Local 엔진).
import { execFileSync } from "node:child_process";
import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import path from "node:path";
import { pathToFileURL } from "node:url";

const E = process.env;
const serverDir = path.resolve(E.OMA_SERVER_DIR ?? "");
const runDir = path.resolve(E.LOCAL_E2E_RUN_DIR ?? "");
const PORT = Number(E.GATEWAY_PORT ?? 443);
export const HOSTS = {
  api: "api.devai.ranikunlabs.com",
  oauth: "oauth.devai.ranikunlabs.com",
  mcp: "mcp.devai.ranikunlabs.com",
  app: "devai.ranikunlabs.com",
};
const UPSTREAM = {
  api: { host: "127.0.0.1", port: Number(E.IDENTITY_SHIM_PORT ?? 18081) },
  app: { host: "127.0.0.1", port: Number(E.FE_PORT ?? 15173) },
};
const TABLES = {
  tokens: E.OAUTH_TOKEN_TABLE ?? "local-platform-oauth-state",
  status: E.OAUTH_ACCOUNT_STATUS_TABLE ?? "local-platform-account-status",
  handoff: E.OAUTH_HANDOFF_TABLE ?? "local-platform-identity-handoff",
};
if (!E.OMA_SERVER_DIR || !E.LOCAL_E2E_RUN_DIR) throw new Error("OMA_SERVER_DIR와 LOCAL_E2E_RUN_DIR이 필요하다");
fs.mkdirSync(runDir, { recursive: true, mode: 0o700 });

// ---- 1) 서버 환경 (OAuth·MCP 핸들러는 process.env를 읽는다). 값은 로그에 쓰지 않는다. ----
const OAUTH_ORIGIN = `https://${HOSTS.oauth}`;
Object.assign(process.env, {
  AWS_ENDPOINT_URL_DYNAMODB: E.DDB_ENDPOINT ?? "http://127.0.0.1:18000",
  AWS_REGION: "ap-northeast-2",
  AWS_ACCESS_KEY_ID: "local",
  AWS_SECRET_ACCESS_KEY: "local",
  OAUTH_ISSUER: OAUTH_ORIGIN,
  OAUTH_RESOURCE_ID: `https://${HOSTS.mcp}/mcp`,
  // 로컬 시험 전용 clientId. 실제 Claude·ChatGPT의 clientId가 아니다.
  OAUTH_CLIENT_ID: E.LOCAL_TEST_CLIENT_ID ?? "local-e2e-test-client",
  OAUTH_TOKEN_TABLE: TABLES.tokens,
  OAUTH_ACCOUNT_STATUS_TABLE: TABLES.status,
  OAUTH_CONSENT_TABLE: TABLES.tokens,
  OAUTH_HANDOFF_TABLE: TABLES.handoff,
  OAUTH_PROVIDER_JWK_PARAM: "local-e2e/provider-jwk",
  OAUTH_COOKIE_KEYS_PARAM: "local-e2e/cookie-keys",
  OAUTH_CONSENT_PATH: "/interaction",
  OAUTH_IDENTITY_LOGIN_URL: E.OAUTH_IDENTITY_LOGIN_URL ?? `https://${HOSTS.app}/login`,
  OAUTH_ORIGIN,
  // 연결 해제 스위치(계약 §10.2.b). 로컬 하네스에서만 켠다(LOCAL_DISCONNECT=true). 기본 꺼짐.
  OAUTH_DISCONNECT_ENABLED: E.LOCAL_DISCONNECT === "true" ? "true" : "false",
  // 로컬 재동의 URL(선택). 로컬로 해석되는 https URL만 쓴다(예: https://devai.ranikunlabs.com/reconsent). 외부 주소를 넣지 않는다.
  ...(E.LOCAL_RECONSENT_URL ? { OAUTH_RECONSENT_URL: E.LOCAL_RECONSENT_URL } : {}),
  OAUTH_DISCONNECT_RETURN_URL: `https://${HOSTS.app}/oauth/disconnect`,
  // MCP: OAuth Bearer 모드. 고정 토큰 경로는 쓰지 않는다.
  OAUTH_MCP_AUTH: "on",
  OAUTH_RESOURCE_METADATA_URL: `${OAUTH_ORIGIN}/.well-known/oauth-protected-resource`,
  REMOTE_HARNESS_ALLOWED_HOSTS: HOSTS.mcp,
});

// ---- 2) 자체 서명 인증서 (SAN: 네 호스트 + localhost). 개인키는 runDir에만 둔다(커밋 금지). ----
const keyPath = path.join(runDir, "gateway-key.pem");
const certPath = path.join(runDir, "gateway-cert.pem");
if (!fs.existsSync(certPath)) {
  const san = [...Object.values(HOSTS).map((h) => `DNS:${h}`), "DNS:localhost", "IP:127.0.0.1"].join(",");
  execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "2",
    "-subj", "/CN=rpl547-local-e2e", "-addext", `subjectAltName=${san}`, "-keyout", keyPath, "-out", certPath], { stdio: "ignore" });
  fs.chmodSync(keyPath, 0o600);
}

// ---- 3) OAuth 핸들러 조립: lambda-handler.mjs의 buildOAuthDeps와 같은 경로. SSM 자리만 로컬 키로 대체한다. ----
const imp = (rel) => import(pathToFileURL(path.join(serverDir, rel)).href);
const { createClockMonitor } = await imp("oauth/clock-sync.mjs");
const { createOAuthLambdaEntry, buildOAuthDeps } = await imp("oauth/lambda-handler.mjs");
const { defaultLoadSdk } = await imp("oauth/runtime-verifier.mjs");
const mcpLambda = await imp("src/lambda.mjs");

const localParams = (() => {
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = { ...privateKey.export({ format: "jwk" }), kid: `local-${randomUUID()}`, use: "sig", alg: "ES256" };
  const cookieKeys = [randomBytes(32).toString("base64url"), randomBytes(32).toString("base64url")];
  return { "local-e2e/provider-jwk": JSON.stringify(jwk), "local-e2e/cookie-keys": JSON.stringify(cookieKeys) };
})();
const getParameter = async (name) => localParams[name];

const clock = createClockMonitor();
const oauthHandler = createOAuthLambdaEntry({
  env: process.env,
  clock,
  loadDeps: async () => buildOAuthDeps(clock, process.env, { sdk: await defaultLoadSdk(), getParameter }),
});

// ---- 4) 요청 변환 ----
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

/** Function URL 이벤트(payload 2.0). 헤더 이름은 소문자, 쿠키는 cookies 배열로 분리한다. */
function toFunctionUrlEvent(req, body, url) {
  const headers = {};
  for (const [k, v] of Object.entries(req.headers)) if (k !== "cookie") headers[k] = Array.isArray(v) ? v.join(",") : v;
  const cookie = req.headers.cookie;
  return {
    version: "2.0",
    rawPath: url.pathname,
    rawQueryString: url.search.startsWith("?") ? url.search.slice(1) : "",
    headers,
    cookies: typeof cookie === "string" && cookie !== "" ? cookie.split("; ") : [],
    requestContext: { http: { method: req.method, sourceIp: req.socket.remoteAddress ?? "127.0.0.1" } },
    body: body.length > 0 ? body.toString("utf8") : "",
    isBase64Encoded: false,
  };
}

function sendResult(res, r) {
  const headers = { ...(r.headers ?? {}) };
  if (Array.isArray(r.cookies) && r.cookies.length > 0) headers["set-cookie"] = r.cookies;
  res.writeHead(r.statusCode ?? 502, headers);
  res.end(r.isBase64Encoded === true ? Buffer.from(r.body ?? "", "base64") : (r.body ?? ""));
}

function proxy(req, res, target) {
  const upstream = http.request({ host: target.host, port: target.port, method: req.method, path: req.url, headers: { ...req.headers, "x-forwarded-proto": "https" } }, (u) => {
    res.writeHead(u.statusCode ?? 502, u.headers);
    u.pipe(res);
  });
  upstream.on("error", () => { res.writeHead(502, { "content-type": "application/json" }); res.end('{"gateway":"upstream unavailable"}'); });
  req.pipe(upstream);
}

const server = https.createServer({ key: fs.readFileSync(keyPath), cert: fs.readFileSync(certPath) }, async (req, res) => {
  const host = String(req.headers.host ?? "").split(":")[0].toLowerCase();
  try {
    if (host === HOSTS.api) {
      // 로컬 전용 진단 경로(/__local-e2e/*)는 공개 호스트로 전달하지 않는다. shim 포트에 직접 접속해서만 쓴다.
      if ((req.url ?? "").startsWith("/__local-e2e")) { res.writeHead(404); return res.end(); }
      // LOCAL_GATEWAY_CORS=1: DEV의 API Gateway HTTP API CORS 설정을 "이렇게 켠다"는 가정으로 흉내 낸다(정확한 FE Origin 하나,
      // credentials 허용, POST·Content-Type만). 기본은 꺼짐 = 현재 코드·인프라에 있는 그대로(CORS 헤더 없음). 이 가정은 DEV 설정이 아니다(G-9 Owner 결정 전).
      if (E.LOCAL_GATEWAY_CORS === "1" && req.headers.origin === `https://${HOSTS.app}`) {
        const cors = { "access-control-allow-origin": req.headers.origin, "access-control-allow-credentials": "true", vary: "Origin" };
        if (req.method === "OPTIONS") {
          res.writeHead(204, { ...cors, "access-control-allow-methods": "POST", "access-control-allow-headers": "content-type", "access-control-max-age": "60" });
          return res.end();
        }
        const orig = res.writeHead.bind(res);
        res.writeHead = (code, headers) => orig(code, { ...(headers ?? {}), ...cors });
      }
      return proxy(req, res, UPSTREAM.api);
    }
    if (host === HOSTS.app) return proxy(req, res, UPSTREAM.app);
    if (host === HOSTS.oauth || host === HOSTS.mcp) {
      const url = new URL(req.url ?? "/", `https://${host}`);
      const event = toFunctionUrlEvent(req, await readBody(req), url);
      const handler = host === HOSTS.oauth ? oauthHandler : mcpLambda.handler;
      const result = await handler(event, {});
      if (host === HOSTS.oauth && url.pathname.startsWith("/disconnect")) console.log(`GATEWAY_DIAG ${req.method} ${url.pathname} status=${result.statusCode} clock=${clock.state()}`); // 진단: 해제 경로의 시계 판독(비밀값 없음)
      return sendResult(res, result);
    }
    res.writeHead(421, { "content-type": "application/json" });
    res.end('{"gateway":"unknown host"}');
  } catch {
    res.writeHead(500, { "content-type": "application/json" });
    res.end('{"gateway":"error"}');
  }
});
server.listen(PORT, "127.0.0.1", () => console.log(`LOCAL_GATEWAY_READY port=${PORT} cert=${certPath}`));
