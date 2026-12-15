// V0.1 내부 Alpha 읽기 전용 점검 (RPL-448 Lane G).
// 실제 DEV에 대해 인증 없이 호출할 수 있는 확인만 한다. 토큰을 쓰지 않고, 상태를 바꾸는 요청을 보내지 않는다.
// 주소는 환경변수로만 받는다. 이 파일에는 기본 주소·실제 URL·비밀값이 없다. 출력에도 주소를 넣지 않는다.
//
// 환경변수:
//   ALPHA_MCP_URL     (필수) MCP 엔드포인트 전체 URL. https이고 경로가 /mcp여야 한다.
//   ALPHA_OAUTH_URL   (선택) OAuth 서비스 기준 URL(https). 없으면 OAuth 단계는 NOT_RUN으로 남는다.
//   ALPHA_EXPECT_FLAG (선택) off(기본) 또는 on. 기대하는 OAUTH_MCP_AUTH 상태.
//
// 실행: node server/deploy/alpha-smoke.mjs
// 종료 코드: 모든 필수 단계가 PASS면 0, 하나라도 FAIL이거나 설정이 잘못되면 1.
// 단계 결과는 한 줄 JSON으로 stdout에 쓴다. 원문 응답 본문과 헤더 값은 출력하지 않는다.

import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";

const MCP_PATH = "/mcp";
const PRM_PATH = "/.well-known/oauth-protected-resource";
const AS_PATH = "/.well-known/oauth-authorization-server";
const TIMEOUT_MS = 10_000;

/** 설정을 검사하고 정규화한다. 잘못되면 사유 문자열을 담은 오류를 던진다(주소 값은 넣지 않는다). */
export function readConfig(env) {
  const mcpRaw = env.ALPHA_MCP_URL;
  if (typeof mcpRaw !== "string" || mcpRaw.trim() === "") throw new Error("ALPHA_MCP_URL이 없다");
  const mcp = parseHttps(mcpRaw.trim(), "ALPHA_MCP_URL");
  if (mcp.pathname !== MCP_PATH) throw new Error("ALPHA_MCP_URL의 경로는 /mcp여야 한다");

  let oauth = null;
  const oauthRaw = env.ALPHA_OAUTH_URL;
  if (typeof oauthRaw === "string" && oauthRaw.trim() !== "") {
    oauth = parseHttps(oauthRaw.trim(), "ALPHA_OAUTH_URL");
  }

  const flagRaw = (env.ALPHA_EXPECT_FLAG ?? "off").trim().toLowerCase();
  if (flagRaw !== "off" && flagRaw !== "on") throw new Error("ALPHA_EXPECT_FLAG는 off 또는 on이어야 한다");

  return { mcpUrl: mcp, origin: mcp.origin, oauthOrigin: oauth ? oauth.origin : null, expectFlag: flagRaw };
}

function parseHttps(raw, name) {
  let url;
  try { url = new URL(raw); } catch { throw new Error(`${name}이 올바른 URL이 아니다`); }
  if (url.protocol !== "https:") throw new Error(`${name}은 https여야 한다`);
  if (url.username !== "" || url.password !== "") throw new Error(`${name}에 인증 정보를 넣지 않는다`);
  return url;
}

function result(name, status, detail) {
  return { step: name, status, ...(detail ? { detail } : {}) };
}

async function probe(fetchImpl, url, init = {}) {
  const res = await fetchImpl(url, { redirect: "manual", signal: AbortSignal.timeout(TIMEOUT_MS), ...init });
  // 본문은 상태 확인에 필요한 경우에만 읽는다. 값은 결과에 넣지 않는다.
  return res;
}

/** 단계별 확인을 실행하고 결과 목록을 돌려준다. fetchImpl은 주입한다(테스트는 가짜 fetch). */
export async function runAlphaSmoke(env, fetchImpl = globalThis.fetch) {
  const cfg = readConfig(env);
  const results = [];

  // 1. /mcp 이외 경로는 404 (MCP Lambda 경로 검사). /revoke도 MCP 쪽에서는 404여야 한다.
  for (const path of ["/", "/revoke", "/mcp/", "/mcpx"]) {
    const name = `non_mcp_path_404 ${path}`;
    try {
      const res = await probe(fetchImpl, new URL(path, cfg.origin), { method: "GET" });
      results.push(result(name, res.status === 404 ? "PASS" : "FAIL", `status=${res.status}`));
    } catch {
      results.push(result(name, "FAIL", "network_error"));
    }
  }

  // 2. 인증 없이 /mcp POST는 401이고 WWW-Authenticate가 Bearer로 시작해야 한다.
  try {
    const res = await probe(fetchImpl, cfg.mcpUrl, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    const challenge = res.headers.get("www-authenticate") ?? "";
    results.push(result("mcp_no_auth_401", res.status === 401 ? "PASS" : "FAIL", `status=${res.status}`));
    results.push(result("mcp_www_authenticate_bearer", /^Bearer\b/.test(challenge) ? "PASS" : "FAIL"));

    // 3. 플래그 상태 추정: 플래그 ON이면 resource_metadata가 붙고, OFF면 붙지 않는다(lambda.mjs 401 규칙).
    const hasPrm = /resource_metadata=/.test(challenge);
    const observed = hasPrm ? "on" : "off";
    results.push(result("flag_state_matches_expectation", observed === cfg.expectFlag ? "PASS" : "FAIL", `expected=${cfg.expectFlag} observed=${observed}`));
  } catch {
    results.push(result("mcp_no_auth_401", "FAIL", "network_error"));
  }

  // 4. OAuth 메타데이터. 기준 URL이 없으면 NOT_RUN으로 남긴다.
  if (cfg.oauthOrigin === null) {
    results.push(result("oauth_prm", "NOT_RUN", "ALPHA_OAUTH_URL 없음"));
    results.push(result("oauth_as_metadata", "NOT_RUN", "ALPHA_OAUTH_URL 없음"));
  } else {
    try {
      const res = await probe(fetchImpl, new URL(PRM_PATH, cfg.oauthOrigin), { method: "GET", headers: { accept: "application/json" } });
      const body = res.status === 200 ? await res.json() : null;
      const ok = body !== null && body.resource === cfg.mcpUrl.href && Array.isArray(body.authorization_servers) && body.authorization_servers.length > 0;
      results.push(result("oauth_prm", ok ? "PASS" : "FAIL", `status=${res.status}`));
    } catch {
      results.push(result("oauth_prm", "FAIL", "network_error_or_bad_json"));
    }
    try {
      const res = await probe(fetchImpl, new URL(AS_PATH, cfg.oauthOrigin), { method: "GET", headers: { accept: "application/json" } });
      const body = res.status === 200 ? await res.json() : null;
      const pkce = body !== null && Array.isArray(body.code_challenge_methods_supported) && body.code_challenge_methods_supported.includes("S256");
      results.push(result("oauth_as_metadata", pkce ? "PASS" : "FAIL", `status=${res.status}`));
    } catch {
      results.push(result("oauth_as_metadata", "FAIL", "network_error_or_bad_json"));
    }
  }

  return results;
}

/**
 * 결과 목록에서 종료 코드를 정한다. NOT_RUN은 실패로 보지 않지만 출력에 그대로 남긴다.
 * 실행된 단계가 0개이면 점검이 돌지 않은 것이므로 실패(1)로 본다(거짓 성공 방지).
 */
export function exitCodeFor(results) {
  if (!Array.isArray(results) || results.length === 0) return 1;
  return results.some((r) => r.status === "FAIL") ? 1 : 0;
}

/**
 * 이 모듈이 직접 실행된 진입점인지 판정한다. 심링크·공백·한글 경로를 실제 경로(realpath)로 풀어 비교한다.
 * 판정 실패는 false다. 이때는 main이 돌지 않으므로, 호출 측은 출력이 없으면 실패로 본다.
 */
export function isEntrypoint(moduleUrl, argv1) {
  if (typeof argv1 !== "string" || argv1 === "") return false;
  try {
    return moduleUrl === pathToFileURL(realpathSync(argv1)).href;
  } catch {
    return false;
  }
}

async function main() {
  let results;
  try {
    results = await runAlphaSmoke(process.env);
  } catch (error) {
    process.stdout.write(`${JSON.stringify({ step: "config", status: "FAIL", detail: error.message })}\n`);
    process.exitCode = 1;
    return;
  }
  if (results.length === 0) {
    process.stdout.write(`${JSON.stringify({ step: "run", status: "FAIL", detail: "실행된 단계가 0개다" })}\n`);
  }
  for (const r of results) process.stdout.write(`${JSON.stringify(r)}\n`);
  process.exitCode = exitCodeFor(results);
}

if (isEntrypoint(import.meta.url, process.argv[1])) {
  await main();
}
