// V0.1 Alpha 읽기 전용 점검(server/deploy/alpha-smoke.mjs) 단위 테스트 (RPL-448 Lane G).
// 가짜 fetch만 쓴다. 네트워크·AWS를 호출하지 않는다. 테스트 주소는 example.test 고정값이다.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { exitCodeFor, isEntrypoint, readConfig, runAlphaSmoke } from "../deploy/alpha-smoke.mjs";

const SMOKE_PATH = fileURLToPath(new URL("../deploy/alpha-smoke.mjs", import.meta.url));

const MCP_URL = "https://mcp.example.test/mcp";
const AUTH_URL = "https://auth.example.test";
const PRM_URL = `${AUTH_URL}/.well-known/oauth-protected-resource`;
const ENV = { ALPHA_MCP_URL: MCP_URL, ALPHA_OAUTH_URL: AUTH_URL, ALPHA_EXPECT_FLAG: "off" };
const OFF_CHALLENGE = 'Bearer realm="oh-my-ai"';
const ON_CHALLENGE = `Bearer resource_metadata="${PRM_URL}"`;

/** 경로·메서드별 응답을 정하는 가짜 fetch. 호출 기록을 calls에 남긴다. */
function fakeFetch(routes, calls = []) {
  return async (url, init = {}) => {
    const u = new URL(url);
    const method = (init.method ?? "GET").toUpperCase();
    calls.push({ url: u.href, method, headers: init.headers ?? {} });
    const key = `${method} ${u.pathname}`;
    const route = routes[key] ?? routes[u.pathname];
    if (route === undefined) throw new Error(`no route ${key}`);
    if (route === "NETWORK") throw new TypeError("fetch failed");
    const { status, headers = {}, json } = route;
    const init2 = { status, headers: { ...headers, ...(json !== undefined ? { "content-type": "application/json" } : {}) } };
    return new Response(json !== undefined ? JSON.stringify(json) : "", init2);
  };
}

function healthyRoutes({ challenge = OFF_CHALLENGE, prmResource = MCP_URL } = {}) {
  return {
    "GET /": { status: 404 },
    "GET /revoke": { status: 404 },
    "GET /mcp/": { status: 404 },
    "GET /mcpx": { status: 404 },
    "POST /mcp": { status: 401, headers: { "WWW-Authenticate": challenge } },
    [`GET /.well-known/oauth-protected-resource`]: { status: 200, json: { resource: prmResource, authorization_servers: [AUTH_URL] } },
    [`GET /.well-known/oauth-authorization-server`]: { status: 200, json: { code_challenge_methods_supported: ["S256"] } },
  };
}

function statusOf(results, step) {
  return results.find((r) => r.step === step)?.status;
}

describe("설정 검사", () => {
  test("주소가 없으면 던진다", () => {
    assert.throws(() => readConfig({ ALPHA_EXPECT_FLAG: "off" }), /ALPHA_MCP_URL/);
  });

  test("http 주소와 /mcp가 아닌 경로는 거부한다", () => {
    assert.throws(() => readConfig({ ...ENV, ALPHA_MCP_URL: "http://mcp.example.test/mcp" }), /https/);
    assert.throws(() => readConfig({ ...ENV, ALPHA_MCP_URL: "https://mcp.example.test/other" }), /\/mcp/);
  });

  test("인증 정보가 든 주소와 잘못된 플래그 값은 거부한다", () => {
    assert.throws(() => readConfig({ ...ENV, ALPHA_MCP_URL: "https://user:pw@mcp.example.test/mcp" }), /인증 정보/);
    assert.throws(() => readConfig({ ...ENV, ALPHA_EXPECT_FLAG: "maybe" }), /off 또는 on/);
  });

  test("플래그 기대값 기본은 off다", () => {
    const cfg = readConfig({ ALPHA_MCP_URL: MCP_URL });
    assert.equal(cfg.expectFlag, "off");
    assert.equal(cfg.oauthOrigin, null);
  });
});

describe("점검 결과", () => {
  test("정상 DEV 상태(플래그 OFF)는 모든 필수 단계가 PASS이고 종료 코드는 0이다", async () => {
    const results = await runAlphaSmoke(ENV, fakeFetch(healthyRoutes()));
    for (const r of results) assert.notEqual(r.status, "FAIL", r.step);
    assert.equal(statusOf(results, "flag_state_matches_expectation"), "PASS");
    assert.equal(statusOf(results, "oauth_prm"), "PASS");
    assert.equal(statusOf(results, "oauth_as_metadata"), "PASS");
    assert.equal(exitCodeFor(results), 0);
  });

  test("/revoke가 200이면 MCP 경로 404 단계가 FAIL이다", async () => {
    const routes = { ...healthyRoutes(), "GET /revoke": { status: 200 } };
    const results = await runAlphaSmoke(ENV, fakeFetch(routes));
    assert.equal(statusOf(results, "non_mcp_path_404 /revoke"), "FAIL");
    assert.equal(exitCodeFor(results), 1);
  });

  test("인증 없는 401에 WWW-Authenticate Bearer가 없으면 FAIL이다", async () => {
    const routes = { ...healthyRoutes(), "POST /mcp": { status: 401 } };
    const results = await runAlphaSmoke(ENV, fakeFetch(routes));
    assert.equal(statusOf(results, "mcp_no_auth_401"), "PASS");
    assert.equal(statusOf(results, "mcp_www_authenticate_bearer"), "FAIL");
  });

  test("플래그 OFF를 기대했는데 resource_metadata가 보이면 플래그 상태 단계가 FAIL이다", async () => {
    const results = await runAlphaSmoke(ENV, fakeFetch(healthyRoutes({ challenge: ON_CHALLENGE })));
    assert.equal(statusOf(results, "flag_state_matches_expectation"), "FAIL");
  });

  test("플래그 ON을 기대하고 resource_metadata가 보이면 PASS다", async () => {
    const results = await runAlphaSmoke({ ...ENV, ALPHA_EXPECT_FLAG: "on" }, fakeFetch(healthyRoutes({ challenge: ON_CHALLENGE })));
    assert.equal(statusOf(results, "flag_state_matches_expectation"), "PASS");
  });

  test("PRM의 resource가 MCP 주소와 다르면 FAIL이다", async () => {
    const results = await runAlphaSmoke(ENV, fakeFetch(healthyRoutes({ prmResource: "https://mcp.example.test/other" })));
    assert.equal(statusOf(results, "oauth_prm"), "FAIL");
  });

  test("AS 메타데이터에 S256이 없으면 FAIL이다", async () => {
    const routes = { ...healthyRoutes(), [`GET /.well-known/oauth-authorization-server`]: { status: 200, json: { code_challenge_methods_supported: ["plain"] } } };
    const results = await runAlphaSmoke(ENV, fakeFetch(routes));
    assert.equal(statusOf(results, "oauth_as_metadata"), "FAIL");
  });

  test("OAuth 주소가 없으면 OAuth 단계는 NOT_RUN이고 실패로 치지 않는다", async () => {
    const { ALPHA_OAUTH_URL: _omit, ...noOauth } = ENV;
    const results = await runAlphaSmoke(noOauth, fakeFetch(healthyRoutes()));
    assert.equal(statusOf(results, "oauth_prm"), "NOT_RUN");
    assert.equal(statusOf(results, "oauth_as_metadata"), "NOT_RUN");
    assert.equal(exitCodeFor(results), 0);
  });

  test("네트워크 오류는 예외 없이 FAIL로 기록된다", async () => {
    const routes = { ...healthyRoutes(), "POST /mcp": "NETWORK" };
    const results = await runAlphaSmoke(ENV, fakeFetch(routes));
    assert.equal(statusOf(results, "mcp_no_auth_401"), "FAIL");
    assert.equal(exitCodeFor(results), 1);
  });
});

describe("안전 경계", () => {
  test("모든 요청에 Authorization 헤더가 없고 GET 또는 POST만 보낸다", async () => {
    const calls = [];
    await runAlphaSmoke(ENV, fakeFetch(healthyRoutes(), calls));
    assert.ok(calls.length > 0);
    for (const c of calls) {
      assert.equal(Object.keys(c.headers).some((k) => k.toLowerCase() === "authorization"), false);
      assert.ok(["GET", "POST"].includes(c.method));
    }
  });

  test("결과 문자열에 주소 값이 나오지 않는다", async () => {
    const results = await runAlphaSmoke(ENV, fakeFetch(healthyRoutes()));
    const text = JSON.stringify(results);
    assert.equal(text.includes("mcp.example.test"), false);
    assert.equal(text.includes("auth.example.test"), false);
  });
});

describe("실행 진입점과 종료 코드", () => {
  test("단계가 0개이면 종료 코드는 1이다", () => {
    assert.equal(exitCodeFor([]), 1);
    assert.equal(exitCodeFor(undefined), 1);
  });

  test("심링크·공백·한글 경로에서도 진입점으로 판정한다", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "alpha smoke 점검-"));
    try {
      const real = path.join(dir, "alpha smoke 실제.mjs");
      copyFileSync(SMOKE_PATH, real);
      const link = path.join(dir, "링크 경로.mjs");
      symlinkSync(real, link);
      const moduleUrl = pathToFileURL(real).href;
      assert.equal(isEntrypoint(moduleUrl, link), true, "심링크를 realpath로 풀어 같은 파일로 본다");
      assert.equal(isEntrypoint(moduleUrl, real), true);
      assert.equal(isEntrypoint(moduleUrl, path.join(dir, "other.mjs")), false);
      assert.equal(isEntrypoint(moduleUrl, undefined), false);
      assert.equal(isEntrypoint(moduleUrl, ""), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("심링크 경로로 직접 실행해도 main이 돌아 출력과 종료 코드 1을 남긴다", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "alpha smoke 실행-"));
    try {
      const real = path.join(dir, "alpha-smoke-copy.mjs");
      copyFileSync(SMOKE_PATH, real);
      const link = path.join(dir, "링크 실행.mjs");
      symlinkSync(real, link);
      const env = { PATH: process.env.PATH };
      const run = spawnSync(process.execPath, [link], { env, encoding: "utf8" });
      assert.equal(run.status, 1, "설정이 없으면 실패 종료");
      const first = JSON.parse(run.stdout.trim().split("\n")[0]);
      assert.equal(first.step, "config");
      assert.equal(first.status, "FAIL");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
