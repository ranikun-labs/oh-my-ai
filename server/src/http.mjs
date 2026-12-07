#!/usr/bin/env node
// Node 기본 http로 POST /mcp (Streamable HTTP, stateless, JSON 응답)를 연다.
// 기본 주소 127.0.0.1:8787. 요청 앞단 검사(Host·Origin·경로·메서드·크기·고정 토큰·한도)는 request-guard.mjs가 맡는다.
// 토큰은 REMOTE_HARNESS_PILOT_TOKEN 환경변수에서만 읽는다. 값은 로그·오류 문구에 넣지 않는다.
import http from "node:http";
import { pathToFileURL } from "node:url";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { createMcpServer } from "./app.mjs";
import { createTechHiveGate } from "./tools/tech-hive-check.mjs";
import { createRequestGuard, MAX_BODY_BYTES, MCP_PATH } from "./request-guard.mjs";

export const DEFAULT_HOST = "127.0.0.1";
export const DEFAULT_PORT = 8787;
export { MAX_BODY_BYTES };
export const PILOT_TOKEN_ENV = "REMOTE_HARNESS_PILOT_TOKEN";

function sendJson(res, status, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store", ...extraHeaders });
  res.end(body);
}

function jsonRpcError(res, status, code, message, extraHeaders = {}) {
  sendJson(res, status, { jsonrpc: "2.0", error: { code, message }, id: null }, extraHeaders);
}

/** Content-Length 헤더를 정수로 바꾼다. 없거나 숫자가 아니면 undefined (스트리밍 제한이 맡는다). */
function contentLengthOf(req) {
  const raw = req.headers["content-length"];
  if (typeof raw !== "string" || !/^\d+$/.test(raw)) return undefined;
  return Number(raw);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", chunk => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        // 413을 읽을 수 있도록 소켓을 바로 끊지 않는다. 더 받지 않고 응답 뒤 연결을 닫는다.
        req.pause();
        reject(Object.assign(new Error("body too large"), { code: "TOO_LARGE" }));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

/**
 * 서버 인스턴스를 만든다 (listen 하지 않는다). 테스트와 람다 어댑터 비교용으로 export.
 * options: { env, runtimeCapabilities, techHiveTimeoutMs, techHiveMaxConcurrent, techHiveResourceLimits } 는 createMcpServer와 같다.
 * techHiveMaxConcurrent(기본 2): Tech Hive 검사 Worker 동시 상한. 넘치면 대기 없이 거부한다. 상한은 서버 인스턴스 하나가 공유한다 (요청마다 새로 만드는 MCP 서버와 무관하게 유지).
 * allowedOrigins: 허용할 Origin 문자열 배열. 기본값 []이면 Origin이 붙은 요청은 모두 거부한다.
 * allowedHosts: 루프백 밖에 추가로 허용할 Host 호스트명 배열. 루프백은 항상 허용한다.
 * pilotToken: 고정 토큰. 있으면 Authorization: Bearer 검사를 한다. 루프백 밖 호스트를 허용하면 필수다 (없으면 생성 시 던진다).
 * exemptTokenPaths: 토큰 검사에서 뺄 경로 목록 (기본 []). 5단계 PRM 경로용 자리다.
 * requestLimit: { serverPerMinute, ipPerMinute, now } 또는 false. 생략하면 pilotToken이 있을 때만 켠다 (기본 전체 30회, IP 20회).
 *   한도는 인증 뒤에 센다. 인증 실패 요청은 카운터를 소진하지 않는다.
 * 생성된 검사기의 실패·한도 카운터는 반환 서버의 guardStats(authFailed, rateLimited)로 읽는다.
 */
export function createHttpServer(options = {}) {
  // 검사기는 생성 시점에 만든다. 설정이 안전하지 않으면 여기서 던진다 (fail closed).
  const guard = createRequestGuard({
    allowedHosts: options.allowedHosts,
    pilotToken: options.pilotToken,
    allowedOrigins: options.allowedOrigins,
    exemptTokenPaths: options.exemptTokenPaths,
    requestLimit: options.requestLimit,
  });
  // 슬롯 계수기는 서버 인스턴스마다 한 개다. 요청마다 만들면 상한이 무의미해진다 (RPL-292 2차).
  const techHiveGate = options.techHiveGate ?? createTechHiveGate(options.techHiveMaxConcurrent);
  const serverOptions = { ...options, techHiveGate };
  const httpServer = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const verdict = guard.check({
        host: req.headers.host,
        origin: req.headers.origin,
        authorization: req.headers.authorization,
        contentLength: contentLengthOf(req),
        sourceIp: req.socket.remoteAddress,
        path: url.pathname,
        method: req.method,
      });
      if (!verdict.ok) {
        // 거부된 요청은 본문을 읽지 않는다. 연결을 닫아 남은 본문을 흘려보내지 않는다.
        jsonRpcError(res, verdict.status, verdict.code, verdict.message, { Connection: "close", ...verdict.headers });
        return;
      }

      let parsed;
      try {
        const raw = await readBody(req);
        parsed = JSON.parse(raw);
      } catch (error) {
        if (error && error.code === "TOO_LARGE") {
          res.setHeader("Connection", "close");
          jsonRpcError(res, 413, -32600, "요청 본문이 256 KB를 넘습니다.");
        } else {
          jsonRpcError(res, 400, -32700, "JSON을 읽을 수 없습니다.");
        }
        return;
      }

      const server = createMcpServer(serverOptions);
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined, // stateless: Mcp-Session-Id를 발급하지 않는다
        enableJsonResponse: true,      // SSE 대신 JSON 한 번 응답
      });
      res.setHeader("Cache-Control", "no-store");
      res.on("close", () => {
        transport.close().catch(() => {});
        server.close().catch(() => {});
      });
      await server.connect(transport);
      await transport.handleRequest(req, res, parsed);
    } catch {
      if (!res.headersSent) jsonRpcError(res, 500, -32603, "서버 내부 오류");
      else res.end();
    }
  });
  httpServer.guardStats = guard.stats;
  return httpServer;
}

/** CLI 진입점. 호스트는 항상 127.0.0.1로 고정한다 (외부 노출 옵션 없음). 토큰은 환경변수에서만 읽는다. */
export function start({ port = DEFAULT_PORT, env = process.env } = {}) {
  let httpServer;
  try {
    httpServer = createHttpServer({ env, pilotToken: env[PILOT_TOKEN_ENV] });
  } catch (error) {
    return Promise.reject(error);
  }
  return new Promise((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(port, DEFAULT_HOST, () => resolve(httpServer));
  });
}

const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const port = process.env.OH_MY_AI_MCP_PORT ? Number(process.env.OH_MY_AI_MCP_PORT) : DEFAULT_PORT;
  start({ port }).then(s => {
    const addr = s.address();
    process.stderr.write(`model_policy MCP listening on http://${DEFAULT_HOST}:${addr.port}${MCP_PATH}\n`);
  }, error => {
    process.stderr.write(`start failed: ${error.code ?? error.message}\n`);
    process.exit(1);
  });
}
