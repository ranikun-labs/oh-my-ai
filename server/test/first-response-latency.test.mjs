// 첫 응답이 늦어 연결이 끊기는 문제 회귀 시험 (RPL-547).
// 인증 탐색의 첫 응답(PRM, 토큰 없는 401)이 무거운 모듈 없이 나오는지, 거부 규칙과 설정 오류 응답이 그대로인지 본다.
// 모듈 로드는 새 프로세스에서 로더 훅으로 기록한다. AWS를 호출하지 않는다.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { warmUpInInit } from "../oauth/init-warmup.mjs";
import { createOAuthLambdaEntry } from "../oauth/lambda-handler.mjs";
import { createOAuthLambdaHandler } from "../oauth/lambda-entry.mjs";
import { buildDefaultHandler, createLambdaHandler } from "../src/lambda.mjs";

const PRM = "/.well-known/oauth-protected-resource";
const MCP_HOST = "mcp.example.test";
const PRM_URL = `https://auth.example.test${PRM}`;
const OAUTH_ENV = {
  OAUTH_ISSUER: "https://auth.example.test",
  OAUTH_RESOURCE_ID: `https://${MCP_HOST}/mcp`,
  OAUTH_CLIENT_ID: "client-test-1",
  OAUTH_TOKEN_TABLE: "oauth-token-test",
  OAUTH_ACCOUNT_STATUS_TABLE: "oauth-status-test",
  OAUTH_CONSENT_TABLE: "oauth-consent-test",
  OAUTH_PROVIDER_JWK_PARAM: "/test/oauth/jwk",
  OAUTH_COOKIE_KEYS_PARAM: "/test/oauth/cookie",
};
const MCP_ENV = {
  REMOTE_HARNESS_ALLOWED_HOSTS: MCP_HOST,
  OAUTH_MCP_AUTH: "on",
  OAUTH_RESOURCE_ID: OAUTH_ENV.OAUTH_RESOURCE_ID,
  OAUTH_ISSUER: OAUTH_ENV.OAUTH_ISSUER,
  OAUTH_RESOURCE_METADATA_URL: PRM_URL,
  OAUTH_TOKEN_TABLE: OAUTH_ENV.OAUTH_TOKEN_TABLE,
  OAUTH_ACCOUNT_STATUS_TABLE: OAUTH_ENV.OAUTH_ACCOUNT_STATUS_TABLE,
};

const event = (method, rawPath, headers = {}, body = "") => ({ rawPath, headers, body, requestContext: { http: { method, sourceIp: "203.0.113.40" } } });

/** 새 프로세스에서 진입점의 handler를 부르고, 응답과 읽은 node_modules 패키지 목록을 돌려준다. */
function coldRequest(entryUrl, env, ev = null) {
  const hook = `export async function load(url, ctx, next) { if (url.includes("/node_modules/")) process._rawDebug("LOAD " + url); return next(url, ctx); }`;
  const code = `
    import { register } from "node:module";
    register("data:text/javascript," + encodeURIComponent(${JSON.stringify(hook)}));
    const { handler } = await import(${JSON.stringify(entryUrl)});
    process._rawDebug("INIT DONE");
    const ev = ${JSON.stringify(ev)};
    process.stdout.write(JSON.stringify(ev === null ? null : await handler(ev, {})));
    process.exit(0);`;
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", code], { env: { PATH: process.env.PATH, ...env }, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  const packagesIn = (text) => [...new Set([...text.matchAll(/^LOAD .*\/node_modules\/((?:@[^/]+\/)?[^/]+)/gm)].map((m) => m[1]))];
  const [init, request] = r.stderr.split("INIT DONE");
  return { res: JSON.parse(r.stdout), packages: packagesIn(r.stderr), initPackages: packagesIn(init), requestPackages: packagesIn(request) };
}

const MCP_ENTRY = new URL("../src/lambda.mjs", import.meta.url).href;
const OAUTH_ENTRY = new URL("../oauth/lambda-handler.mjs", import.meta.url).href;

describe("RPL-547 탐색 첫 응답은 외부 패키지를 읽지 않는다", () => {
  test("OAuth 함수: 콜드 PRM은 조립 없이 200이다", () => {
    const { res, packages } = coldRequest(OAUTH_ENTRY, OAUTH_ENV, event("GET", PRM));
    assert.equal(res.statusCode, 200);
    assert.equal(JSON.parse(res.body).resource, OAUTH_ENV.OAUTH_RESOURCE_ID);
    assert.deepEqual(packages, []);
  });

  test("MCP 함수: 토큰 없는 콜드 요청은 401과 PRM 주소를 주고, PRM GET은 200이다", () => {
    const denied = coldRequest(MCP_ENTRY, MCP_ENV, event("POST", "/mcp", { host: MCP_HOST }, "{}"));
    assert.equal(denied.res.statusCode, 401);
    assert.equal(denied.res.headers["WWW-Authenticate"], `Bearer resource_metadata="${PRM_URL}"`);
    assert.deepEqual(denied.packages, []);
    const prm = coldRequest(MCP_ENTRY, MCP_ENV, event("GET", `${PRM}/mcp`, { host: MCP_HOST }));
    assert.equal(prm.res.statusCode, 200);
    assert.deepEqual(prm.packages, []);
  });

  test("기록 장치 확인: 도구 목록 요청은 MCP SDK를 읽는다", () => {
    const env = { REMOTE_HARNESS_ALLOWED_HOSTS: MCP_HOST, REMOTE_HARNESS_PILOT_TOKEN: "test-only-token" };
    const headers = { host: MCP_HOST, authorization: "Bearer test-only-token", "content-type": "application/json", accept: "application/json, text/event-stream" };
    const { res, packages } = coldRequest(MCP_ENTRY, env, event("POST", "/mcp", headers, JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })));
    assert.equal(res.statusCode, 200);
    assert.ok(packages.includes("@modelcontextprotocol/sdk"));
  });
});

describe("RPL-547 OAuth 함수: 조립 전 PRM 응답은 조립 뒤와 같다", () => {
  const entryWith = (env) => {
    const calls = { loadDeps: 0 };
    const entry = createOAuthLambdaEntry({ env, loadDeps: async () => { calls.loadDeps += 1; throw new Error("조립하면 안 된다"); } });
    return { entry, calls };
  };

  test("GET·다른 메서드·Origin·브라우저 요청의 응답이 전체 핸들러와 글자까지 같다", async () => {
    const full = createOAuthLambdaHandler({ service: { callback() {} }, issuer: OAUTH_ENV.OAUTH_ISSUER, resourceId: OAUTH_ENV.OAUTH_RESOURCE_ID });
    const { entry, calls } = entryWith(OAUTH_ENV);
    const cases = [
      [200, event("GET", PRM)], [405, event("POST", PRM)], [405, event("HEAD", PRM)],
      [403, event("GET", PRM, { Origin: "https://evil.example.test" })],
      [403, event("GET", PRM, { origin: "https://evil.example.test", accept: "text/html", "sec-fetch-mode": "navigate" })],
    ];
    for (const [status, ev] of cases) {
      const quick = await entry(ev, {});
      assert.equal(quick.statusCode, status);
      assert.deepEqual(quick, await full(ev));
    }
    assert.equal(calls.loadDeps, 0);
  });

  test("PRM이 아닌 경로는 여전히 조립을 거친다(조립 실패는 503)", async () => {
    const { entry, calls } = entryWith(OAUTH_ENV);
    for (const path of ["/.well-known/oauth-authorization-server", `${PRM}/mcp`, "/authorize"]) {
      assert.equal((await entry(event("GET", path), {})).statusCode, 503, path);
    }
    assert.equal(calls.loadDeps, 3);
  });

  test("설정이 없거나 틀리면 PRM도 503, OAUTH_ORIGIN 형식 오류면 403이다", async () => {
    const deps = async () => ({ dynamoClient: {}, commands: {}, getParameter: async () => undefined, syncState: () => "synced" });
    const cases = [
      [503, { OAUTH_ISSUER: undefined }], [503, { OAUTH_COOKIE_KEYS_PARAM: " " }],
      [503, { OAUTH_ISSUER: "http://auth.example.test" }], [503, { OAUTH_RESOURCE_ID: "not-a-url" }],
      [503, { OAUTH_RECONSENT_URL: "http://x.example.test" }], [503, { OAUTH_CHATGPT_CLIENT_ID: OAUTH_ENV.OAUTH_CLIENT_ID }],
      [403, { OAUTH_ORIGIN: "https://auth.example.test/" }],
    ];
    for (const [status, bad] of cases) {
      const entry = createOAuthLambdaEntry({ env: { ...OAUTH_ENV, ...bad }, loadDeps: deps });
      assert.equal((await entry(event("GET", PRM), {})).statusCode, status, JSON.stringify(bad));
    }
  });
});

describe("RPL-547 MCP 함수: 검증기를 늦게 읽어도 거부 규칙은 그대로다", () => {
  const post = (headers = {}) => event("POST", "/mcp", { host: MCP_HOST, ...headers }, "{}");
  const BEARER = { authorization: "Bearer opaque-test" };

  test("검증기 설정이 없거나 틀리면 토큰이 없어도 모든 요청이 500이다", async () => {
    for (const bad of [{ OAUTH_TOKEN_TABLE: undefined }, { OAUTH_ACCOUNT_STATUS_TABLE: " " }, { OAUTH_RESOURCE_ID: "http://x.example.test/mcp" }, { OAUTH_RESOURCE_METADATA_URL: "" }, { REMOTE_HARNESS_ALLOWED_HOSTS: "" }]) {
      const handler = await buildDefaultHandler({ ...MCP_ENV, ...bad }, { loadVerifier: async () => assert.fail("읽으면 안 된다") });
      for (const ev of [post(), post(BEARER), event("GET", PRM, { host: MCP_HOST })]) {
        assert.equal((await handler(ev)).statusCode, 500, JSON.stringify(bad));
      }
    }
  });

  test("Host·Origin 검사가 먼저이고, 토큰 없는 요청은 검증기를 읽지 않는다", async () => {
    let loads = 0;
    const handler = await buildDefaultHandler(MCP_ENV, { loadVerifier: async () => { loads += 1; return async () => ({ ok: false, status: 401 }); } });
    assert.equal((await handler(post({ host: "evil.example.test", ...BEARER }))).statusCode, 403);
    assert.equal((await handler(post({ origin: "https://evil.example.test", ...BEARER }))).statusCode, 403);
    assert.equal((await handler(post())).statusCode, 401);
    assert.equal(loads, 0);
    assert.equal((await handler(post(BEARER))).statusCode, 401);
    assert.equal((await handler(post(BEARER))).statusCode, 401);
    assert.equal(loads, 1, "검증기는 한 번만 만든다");
  });

  test("검증기를 준비하지 못하면 토큰이 있는 요청은 500으로 닫힌다. 검증 중 저장소 오류는 기존처럼 503이다", async () => {
    for (const loadVerifier of [async () => null, async () => { throw new Error("load failed"); }]) {
      const handler = await buildDefaultHandler(MCP_ENV, { loadVerifier });
      assert.equal((await handler(post(BEARER))).statusCode, 500);
    }
    const storeDown = await buildDefaultHandler(MCP_ENV, { loadVerifier: async () => async () => { throw new Error("store"); } });
    assert.equal((await storeDown(post(BEARER))).statusCode, 503);
  });
});

describe("RPL-547 함수가 뜰 때(INIT) 미리 준비해, 다음 요청으로 기다림이 옮겨가지 않는다", () => {
  const LAMBDA = { AWS_LAMBDA_FUNCTION_NAME: "fn-test", AWS_REGION: "us-east-1" };

  test("MCP 함수: SDK·검증기·AWS SDK를 INIT에서 읽고, 첫 요청은 새로 읽지 않는다", () => {
    const { res, initPackages, requestPackages } = coldRequest(MCP_ENTRY, { ...MCP_ENV, ...LAMBDA }, event("POST", "/mcp", { host: MCP_HOST }, "{}"));
    assert.equal(res.statusCode, 401);
    for (const name of ["@modelcontextprotocol/sdk", "oidc-provider", "@aws-sdk/client-dynamodb", "@aws-sdk/lib-dynamodb"]) assert.ok(initPackages.includes(name), name);
    assert.deepEqual(requestPackages, []);
  });

  test("OAuth 함수: 조립을 INIT에서 시작한다. 키 저장소가 닫혀 있어도 뜨고, 안내 문서는 200이다", () => {
    const env = { ...OAUTH_ENV, ...LAMBDA, AWS_ACCESS_KEY_ID: "test", AWS_SECRET_ACCESS_KEY: "test", AWS_ENDPOINT_URL: "http://127.0.0.1:9" };
    const { res, initPackages } = coldRequest(OAUTH_ENTRY, env, event("GET", PRM));
    assert.equal(res.statusCode, 200);
    for (const name of ["oidc-provider", "@aws-sdk/client-dynamodb", "@aws-sdk/client-ssm"]) assert.ok(initPackages.includes(name), name);
  });

  test("OAuth 함수: 조립은 요청 없이 끝나고, 다음 요청은 그 결과를 쓴다", async () => {
    let loads = 0;
    const entry = createOAuthLambdaEntry({ env: OAUTH_ENV, loadDeps: async () => { loads += 1; return {}; }, assemble: async () => ({ handler: async () => ({ statusCode: 200, body: "assembled" }), service: {} }) });
    await warmUpInInit(LAMBDA, entry.prepare);
    assert.equal(loads, 1);
    assert.equal((await entry(event("GET", "/.well-known/oauth-authorization-server"), {})).body, "assembled");
    assert.equal(loads, 1);
  });

  test("OAuth 함수: INIT 조립이 실패해도 남지 않는다. 다음 요청이 다시 조립하고, 계속 실패하면 503이다", async () => {
    let loads = 0;
    const entry = createOAuthLambdaEntry({ env: OAUTH_ENV, loadDeps: async () => { loads += 1; if (loads < 3) throw new Error("down"); return {}; }, assemble: async () => ({ handler: async () => ({ statusCode: 200 }), service: {} }) });
    await warmUpInInit(LAMBDA, entry.prepare);
    assert.equal((await entry(event("GET", "/authorize"), {})).statusCode, 503);
    assert.equal((await entry(event("GET", "/authorize"), {})).statusCode, 200);
    assert.equal(loads, 3);
  });

  test("필수 설정이 없으면 INIT에서도 외부 패키지를 읽지 않는다", () => {
    assert.deepEqual(coldRequest(OAUTH_ENTRY, LAMBDA).packages, []);
    assert.deepEqual(coldRequest(MCP_ENTRY, { ...LAMBDA, OAUTH_MCP_AUTH: "on" }).packages, []);
  });

  test("Lambda 밖에서는 준비하지 않고, 안에서는 오류를 던지지 않으며 한도를 넘으면 기다리지 않는다", async () => {
    await warmUpInInit({}, () => assert.fail("부르면 안 된다"));
    await warmUpInInit(LAMBDA, async () => { throw new Error("down"); });
    await warmUpInInit(LAMBDA, () => { throw new Error("sync"); });
    await warmUpInInit(LAMBDA, () => new Promise(() => {}), { limitMs: 10 });
  });
});

describe("RPL-547 늦게 읽기의 재시도와 인스턴스 공유 상태", () => {
  test("검증기 준비가 한 번 실패해도 다음 요청은 다시 준비해 통과한다", async () => {
    let loads = 0;
    const loadVerifier = async () => { loads += 1; return loads === 1 ? null : async () => ({ ok: false, status: 401 }); };
    const handler = await buildDefaultHandler(MCP_ENV, { loadVerifier });
    const ev = event("POST", "/mcp", { host: MCP_HOST, authorization: "Bearer opaque-test" }, "{}");
    assert.equal((await handler(ev)).statusCode, 500);
    assert.equal((await handler(ev)).statusCode, 401);
    assert.equal(loads, 2);
  });

  test("동시 검사 요청은 인스턴스의 같은 상한(2)을 나눠 쓴다: 3개 중 1개는 거부된다", async () => {
    const handler = createLambdaHandler({ REMOTE_HARNESS_ALLOWED_HOSTS: MCP_HOST, REMOTE_HARNESS_PILOT_TOKEN: "test-only-token" });
    const headers = { host: MCP_HOST, authorization: "Bearer test-only-token", "content-type": "application/json", accept: "application/json, text/event-stream" };
    const call = (id) => handler(event("POST", "/mcp", headers, JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "tech_hive_check_draft", arguments: { draft: "점검 초안" } } })));
    const bodies = (await Promise.all([call(1), call(2), call(3)])).map((r) => r.body);
    assert.equal(bodies.filter((b) => b.includes("검사 요청이 많아")).length, 1);
  });
});

describe("RPL-547 배포 전 패키지 점검은 토큰 검증기 읽기 실패를 잡는다", () => {
  const ROOT = fileURLToPath(new URL("../../", import.meta.url));

  /** 스크립트에 들어 있는 점검 코드를 꺼내, 패키지 모양의 임시 폴더에서 돌린다. */
  function runSmoke(script, { omitPackage = null } = {}) {
    const text = fs.readFileSync(path.join(ROOT, script), "utf8");
    const smoke = /<<'SMOKE_JS'\n([\s\S]*?)\nSMOKE_JS\n/.exec(text)[1];
    const inputs = /PACKAGE_PATHS=\(([\s\S]*?)\)/.exec(text)[1].replace(/\\\n/g, " ").split(/\s+/).filter(Boolean);
    const stage = fs.mkdtempSync(path.join(os.tmpdir(), "rpl547-smoke-"));
    try {
      for (const p of inputs) fs.cpSync(path.join(ROOT, p), path.join(stage, p), { recursive: true });
      const modules = path.join(ROOT, "server/node_modules");
      const out = path.join(stage, "server/node_modules");
      fs.mkdirSync(out);
      for (const name of fs.readdirSync(modules)) if (name !== omitPackage) fs.symlinkSync(path.join(modules, name), path.join(out, name));
      const file = path.join(stage, "smoke.mjs");
      fs.writeFileSync(file, smoke);
      return spawnSync(process.execPath, [file], { cwd: stage, encoding: "utf8", env: { PATH: process.env.PATH, SMOKE_TOKEN: "test-only-token", SMOKE_LAMBDA_URL: new URL(`file://${stage}/server/src/lambda.mjs`).href } });
    } finally {
      fs.rmSync(stage, { recursive: true, force: true });
    }
  }

  for (const script of ["server/deploy/lambda-pilot.sh", "scripts/deploy/build-package.sh"]) {
    test(`${script}: 정상 패키지는 통과하고, AWS SDK가 빠지면 실패한다`, () => {
      const good = runSmoke(script);
      assert.equal(good.status, 0, good.stderr);
      const broken = runSmoke(script, { omitPackage: "@aws-sdk" });
      assert.equal(broken.status, 1);
      assert.match(broken.stderr, /token verifier/);
    });
  }
});
