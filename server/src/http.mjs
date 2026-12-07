#!/usr/bin/env node
// Node 기본 http로 POST /mcp (Streamable HTTP, stateless, JSON 응답)를 연다.
// 기본 주소 127.0.0.1:8787. 로그인·토큰 검사 없음 (로컬 전용, 계약 §2.3·§2.4).
import http from "node:http";
import { pathToFileURL } from "node:url";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { createMcpServer } from "./app.mjs";
import { createTechHiveGate } from "./tools/tech-hive-check.mjs";

export const DEFAULT_HOST = "127.0.0.1";
export const DEFAULT_PORT = 8787;
export const MAX_BODY_BYTES = 256 * 1024; // 계약 §2.5 요청 본문 최대 256 KB
const MCP_PATH = "/mcp";
const LOOPBACK_HOSTNAMES = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

function sendJson(res, status, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store", ...extraHeaders });
  res.end(body);
}

function jsonRpcError(res, status, code, message) {
  sendJson(res, status, { jsonrpc: "2.0", error: { code, message }, id: null });
}

/** DNS 재바인딩 방어: Host 헤더 호스트명이 루프백일 때만 처리한다. */
function hostIsLoopback(req) {
  const host = req.headers.host;
  if (typeof host !== "string") return false;
  let hostname;
  try {
    hostname = new URL(`http://${host}`).hostname;
  } catch {
    return false;
  }
  return LOOPBACK_HOSTNAMES.has(hostname);
}

/**
 * Origin 검사: Origin 헤더가 없으면 통과(네이티브 클라이언트). 있으면 허용 목록과 정확히 일치해야 한다.
 * 대소문자 무시·와일드카드·"null"은 허용하지 않는다. 중복 헤더는 ", "로 합쳐져 일치하지 않는다.
 */
function originAllowed(req, allowed) {
  const origin = req.headers.origin;
  if (origin === undefined) return true;
  return allowed.has(origin);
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
 */
export function createHttpServer(options = {}) {
  const allowedOrigins = new Set(options.allowedOrigins ?? []);
  // 슬롯 계수기는 서버 인스턴스마다 한 개다. 요청마다 만들면 상한이 무의미해진다 (RPL-292 2차).
  const techHiveGate = options.techHiveGate ?? createTechHiveGate(options.techHiveMaxConcurrent);
  const serverOptions = { ...options, techHiveGate };
  return http.createServer(async (req, res) => {
    try {
      if (!hostIsLoopback(req)) {
        jsonRpcError(res, 403, -32000, "Host 헤더가 루프백이 아니어서 거부합니다.");
        return;
      }
      if (!originAllowed(req, allowedOrigins)) {
        jsonRpcError(res, 403, -32000, "허용되지 않은 Origin이어서 거부합니다.");
        return;
      }
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname !== MCP_PATH) {
        jsonRpcError(res, 404, -32000, "경로가 없습니다. 엔드포인트는 POST /mcp 입니다.");
        return;
      }
      if (req.method === "GET" || req.method === "DELETE") {
        // 서버가 먼저 보내는 기능과 세션이 없다 (계약 §2.3).
        jsonRpcError(res, 405, -32000, "이 엔드포인트는 POST만 받습니다.");
        return;
      }
      if (req.method !== "POST") {
        jsonRpcError(res, 405, -32000, "허용되지 않는 메서드입니다.");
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
}

/** CLI 진입점. 호스트는 항상 127.0.0.1로 고정한다 (외부 노출 옵션 없음). */
export function start({ port = DEFAULT_PORT, env = process.env } = {}) {
  const httpServer = createHttpServer({ env });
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
