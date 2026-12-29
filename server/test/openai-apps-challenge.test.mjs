// RPL-605: GET /.well-known/openai-apps-challenge (OpenAI 소유 확인 값, 로그인 없이 응답하는 예외 경로 하나).
// 실제 AWS·네트워크를 쓰지 않는다. 이벤트 객체로 createLambdaHandler를 직접 부른다. 값은 이 파일의 고정 테스트 값뿐이다.
import assert from "node:assert/strict";
import { afterEach, describe, test } from "node:test";
import { readdir, readFile } from "node:fs/promises";
import { createLambdaHandler } from "../src/lambda.mjs";
import { createRequestGuard } from "../src/request-guard.mjs";
import { OPENAI_CHALLENGE_ENV, OPENAI_CHALLENGE_PATH, readOpenAiChallenge } from "../src/openai-apps-challenge.mjs";

const TOKEN = "test-only-rpl605-token-0123456789";
const HOST = "lambda-pilot.example.test";
const SOURCE_IP = "203.0.113.20";
const CHALLENGE = "test-only-openai-challenge-AbC-123_xyz";
const LIST_BODY = JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
const BASE_ENV = {
  REMOTE_HARNESS_PILOT_TOKEN: TOKEN,
  REMOTE_HARNESS_ALLOWED_HOSTS: HOST,
  XDG_CONFIG_HOME: "/nonexistent-rpl605-config",
};

function withChallenge(value) {
  return value === undefined ? { ...BASE_ENV } : { ...BASE_ENV, OPENAI_APPS_CHALLENGE: value };
}

/** payload 2.0 함수 URL 이벤트. authorization이 undefined면 맞는 토큰을 붙인다. null이면 헤더를 뺀다. */
function event({ method = "GET", rawPath = OPENAI_CHALLENGE_PATH, body, authorization, headers = {} } = {}) {
  const auth = authorization === undefined ? `Bearer ${TOKEN}` : authorization;
  const merged = {
    host: HOST,
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "mcp-protocol-version": "2025-06-18",
    authorization: auth ?? undefined,
    ...headers,
  };
  const cleaned = Object.fromEntries(Object.entries(merged).filter(([, v]) => v !== undefined));
  return {
    version: "2.0",
    rawPath,
    rawQueryString: "",
    headers: cleaned,
    requestContext: { http: { method, path: rawPath, sourceIp: SOURCE_IP } },
    body,
    isBase64Encoded: false,
  };
}

function header(res, name) {
  const key = Object.keys(res.headers ?? {}).find(k => k.toLowerCase() === name.toLowerCase());
  return key === undefined ? undefined : res.headers[key];
}

// 로그·표준 출력·표준 오류에 값이 새지 않는지 본다. 테스트 동안 쓰인 텍스트를 모두 모은다.
const captured = [];
const originals = { log: console.log, info: console.info, warn: console.warn, error: console.error, write: process.stderr.write.bind(process.stderr), out: process.stdout.write.bind(process.stdout) };
function capture() {
  const sink = (...args) => { captured.push(args.map(a => (typeof a === "string" ? a : JSON.stringify(a) ?? "")).join(" ")); };
  console.log = sink; console.info = sink; console.warn = sink; console.error = sink;
  process.stderr.write = (chunk) => { captured.push(String(chunk)); return true; };
  process.stdout.write = (chunk) => { captured.push(String(chunk)); return true; };
}
function restore() {
  console.log = originals.log; console.info = originals.info; console.warn = originals.warn; console.error = originals.error;
  process.stderr.write = originals.write; process.stdout.write = originals.out;
}
afterEach(() => { restore(); captured.length = 0; });

describe("값 형식 검사 (readOpenAiChallenge)", () => {
  test("없음·빈 값·공백·줄바꿈·비ASCII·513자는 null, 1자와 512자는 통과", () => {
    assert.equal(readOpenAiChallenge({}), null);
    assert.equal(readOpenAiChallenge({ OPENAI_APPS_CHALLENGE: "" }), null);
    assert.equal(readOpenAiChallenge({ OPENAI_APPS_CHALLENGE: " abc" }), null);
    assert.equal(readOpenAiChallenge({ OPENAI_APPS_CHALLENGE: "a b" }), null);
    assert.equal(readOpenAiChallenge({ OPENAI_APPS_CHALLENGE: "abc\n" }), null);
    assert.equal(readOpenAiChallenge({ OPENAI_APPS_CHALLENGE: "a\r\nb" }), null);
    assert.equal(readOpenAiChallenge({ OPENAI_APPS_CHALLENGE: "확인값" }), null);
    assert.equal(readOpenAiChallenge({ OPENAI_APPS_CHALLENGE: "x".repeat(513) }), null);
    assert.equal(readOpenAiChallenge({ OPENAI_APPS_CHALLENGE: "x" }), "x");
    assert.equal(readOpenAiChallenge({ OPENAI_APPS_CHALLENGE: "x".repeat(512) }), "x".repeat(512));
  });
});

describe("OPENAI_APPS_CHALLENGE 응답", () => {
  test("값이 없으면 GET 404이고 /mcp 정상 응답은 그대로다", async () => {
    const run = createLambdaHandler(withChallenge());
    const res = await run(event({ method: "GET" }));
    assert.equal(res.statusCode, 404);
    const ok = await run(event({ method: "POST", rawPath: "/mcp", body: LIST_BODY }));
    assert.equal(ok.statusCode, 200);
  });

  test("정상 값이면 GET 200, text/plain, no-store, 본문은 값 그대로(줄바꿈 없음)", async () => {
    const res = await createLambdaHandler(withChallenge(CHALLENGE)).call(null, event({ method: "GET" }));
    assert.equal(res.statusCode, 200);
    assert.equal(header(res, "Content-Type"), "text/plain; charset=utf-8");
    assert.equal(header(res, "Cache-Control"), "no-store");
    assert.equal(res.body, CHALLENGE);
    assert.equal(res.isBase64Encoded, undefined);
  });

  test("HEAD는 본문 없이 같은 상태와 헤더", async () => {
    const run = createLambdaHandler(withChallenge(CHALLENGE));
    const get = await run(event({ method: "GET" }));
    const head = await run(event({ method: "HEAD" }));
    assert.equal(head.statusCode, 200);
    assert.equal(head.body, "");
    assert.equal(header(head, "Content-Type"), header(get, "Content-Type"));
    assert.equal(header(head, "Cache-Control"), header(get, "Cache-Control"));
  });

  test("GET·HEAD가 아닌 메서드는 405이고 값을 주지 않는다", async () => {
    const run = createLambdaHandler(withChallenge(CHALLENGE));
    for (const method of ["POST", "PUT", "DELETE", "PATCH", "OPTIONS"]) {
      const res = await run(event({ method, body: "{}" }));
      assert.equal(res.statusCode, 405, method);
      assert.equal(header(res, "Allow"), "GET, HEAD", method);
      assert.equal(res.body.includes(CHALLENGE), false, method);
    }
  });

  test("잘못된 값이면 기동은 던지지 않고 이 경로만 404다. /mcp는 정상이다", async () => {
    for (const bad of ["", " ", "a b", "abc\n", "a\r\nb", "확인", "x".repeat(513)]) {
      let run;
      assert.doesNotThrow(() => { run = createLambdaHandler(withChallenge(bad)); });
      const res = await run(event({ method: "GET" }));
      assert.equal(res.statusCode, 404, JSON.stringify(bad).slice(0, 20));
      const mcp = await run(event({ method: "POST", rawPath: "/mcp", body: LIST_BODY }));
      assert.equal(mcp.statusCode, 200);
    }
  });

  test("경계값 1자와 512자는 응답한다", async () => {
    for (const value of ["x", "y".repeat(512)]) {
      const res = await createLambdaHandler(withChallenge(value)).call(null, event({ method: "GET" }));
      assert.equal(res.statusCode, 200);
      assert.equal(res.body, value);
    }
  });

  test("비슷한 경로는 값이 있어도 모두 404다 (끝 슬래시, 대소문자, 인코딩, 하위 경로, 접두 경로)", async () => {
    const run = createLambdaHandler(withChallenge(CHALLENGE));
    const similar = [
      `${OPENAI_CHALLENGE_PATH}/`,
      "/.well-known/OpenAI-Apps-Challenge",
      "/.well-known/openai-apps-challenge%2F",
      "/.well-known/%6Fpenai-apps-challenge",
      `${OPENAI_CHALLENGE_PATH}/extra`,
      `/x${OPENAI_CHALLENGE_PATH}`,
      "/.well-known/openai-apps-challenge.txt",
      "/.well-known",
      "/",
    ];
    for (const rawPath of similar) {
      const res = await run(event({ method: "GET", rawPath }));
      assert.equal(res.statusCode, 404, rawPath);
      assert.equal(res.body.includes(CHALLENGE), false, rawPath);
    }
  });

  test("/mcp 무인증은 여전히 401이고, 값을 설정해도 응답이 같다", async () => {
    const without = await createLambdaHandler(withChallenge()).call(null, event({ method: "POST", rawPath: "/mcp", body: LIST_BODY, authorization: null }));
    const withValue = await createLambdaHandler(withChallenge(CHALLENGE)).call(null, event({ method: "POST", rawPath: "/mcp", body: LIST_BODY, authorization: null }));
    assert.equal(withValue.statusCode, 401);
    assert.deepEqual(withValue, without);
  });

  test("/mcp 잘못된 토큰은 401이고 값을 설정해도 바뀌지 않는다", async () => {
    const res = await createLambdaHandler(withChallenge(CHALLENGE)).call(null, event({ method: "POST", rawPath: "/mcp", body: LIST_BODY, authorization: "Bearer wrong-token-value" }));
    assert.equal(res.statusCode, 401);
  });

  test("/mcp 정상 토큰은 tools/list 결과를 준다", async () => {
    const res = await createLambdaHandler(withChallenge(CHALLENGE)).call(null, event({ method: "POST", rawPath: "/mcp", body: LIST_BODY }));
    assert.equal(res.statusCode, 200);
    assert.ok(JSON.parse(res.body).result.tools.length > 0);
  });

  test("로그·표준 출력·표준 오류에 값이 없다 (성공, HEAD, 405, 404 경로 모두)", async () => {
    capture();
    const run = createLambdaHandler(withChallenge(CHALLENGE));
    await run(event({ method: "GET" }));
    await run(event({ method: "HEAD" }));
    await run(event({ method: "POST", body: "{}" }));
    await run(event({ method: "GET", rawPath: `${OPENAI_CHALLENGE_PATH}/` }));
    await run(event({ method: "POST", rawPath: "/mcp", body: LIST_BODY, authorization: "Bearer wrong-token-value" }));
    restore();
    const text = captured.join("\n");
    assert.equal(text.includes(CHALLENGE), false);
    assert.equal(text.includes(TOKEN), false);
  });
});

// 운영과 같은 OAuth 모드(OAUTH_MCP_AUTH=on)에서도 확인 경로는 200이고, /mcp 무인증은 401이다.
describe("OAuth 모드(운영 구성)에서의 확인 경로", () => {
  const OAUTH_ENV = {
    OAUTH_MCP_AUTH: "on",
    OAUTH_RESOURCE_METADATA_URL: "https://mcp.example.test/.well-known/oauth-protected-resource",
    XDG_CONFIG_HOME: "/nonexistent-rpl605-config",
    REMOTE_HARNESS_ALLOWED_HOSTS: HOST,
    OPENAI_APPS_CHALLENGE: CHALLENGE,
  };
  const verifyAccess = async () => ({ ok: false, reason: "invalid_token" });

  test("확인 경로 GET은 로그인 없이 200이고 값을 그대로 준다", async () => {
    const run = createLambdaHandler(OAUTH_ENV, { verifyAccess });
    const res = await run(event({ method: "GET", authorization: null }));
    assert.equal(res.statusCode, 200);
    assert.equal(res.body, CHALLENGE);
    assert.equal(header(res, "Content-Type"), "text/plain; charset=utf-8");
  });

  test("/mcp 무인증은 401이고 확인 값을 주지 않는다", async () => {
    const run = createLambdaHandler(OAUTH_ENV, { verifyAccess });
    const res = await run(event({ method: "POST", rawPath: "/mcp", body: LIST_BODY, authorization: null }));
    assert.equal(res.statusCode, 401);
    assert.equal(res.body.includes(CHALLENGE), false);
  });
});

// OAuth 서버(oauth/)는 확인 값을 읽지도 열지도 않는다. 공용 검사기(request-guard)에 값을 넘기지 않으면 경로는 404다.
describe("OAuth 서버 구성에서는 확인 경로가 열리지 않는다", () => {
  test("공용 검사기에 확인 값을 넘기지 않으면 확인 경로는 404이고 /mcp 판정은 그대로다", () => {
    const guard = createRequestGuard({ allowedHosts: [HOST], externalAuth: true });
    const verdict = guard.check({ host: HOST, path: OPENAI_CHALLENGE_PATH, method: "GET" });
    assert.equal(verdict.ok, false);
    assert.equal(verdict.status, 404);
  });

  test("OAuth 서버 소스는 확인 환경변수와 확인 모듈을 참조하지 않는다", async () => {
    const dir = new URL("../oauth/", import.meta.url);
    const files = (await readdir(dir)).filter(name => name.endsWith(".mjs"));
    for (const name of files) {
      const text = await readFile(new URL(name, dir), "utf8");
      assert.equal(text.includes(OPENAI_CHALLENGE_ENV), false, name);
      assert.equal(text.includes("openai-apps-challenge"), false, name);
    }
  });
});

// 허용되지 않은 Host나 외부 Origin은 확인 경로에서도 403이고 값이 나오지 않는다.
describe("확인 경로의 Host·Origin 검사", () => {
  const OAUTH_ENV = {
    OAUTH_MCP_AUTH: "on",
    OAUTH_RESOURCE_METADATA_URL: "https://mcp.example.test/.well-known/oauth-protected-resource",
    XDG_CONFIG_HOME: "/nonexistent-rpl605-config",
    REMOTE_HARNESS_ALLOWED_HOSTS: HOST,
    OPENAI_APPS_CHALLENGE: CHALLENGE,
  };
  const verifyAccess = async () => ({ ok: false, reason: "invalid_token" });
  const configs = [["고정 토큰 구성", withChallenge(CHALLENGE)], ["OAuth 구성", OAUTH_ENV]];

  for (const [label, env] of configs) {
    test(label + ": 다른 Host는 403이고 값이 없다", async () => {
      const run = createLambdaHandler(env, { verifyAccess });
      const res = await run(event({ method: "GET", headers: { host: "evil.example.test" } }));
      assert.equal(res.statusCode, 403);
      assert.equal(res.body.includes(CHALLENGE), false);
    });

    test(label + ": 외부 Origin은 403이고 값이 없다", async () => {
      const run = createLambdaHandler(env, { verifyAccess });
      const res = await run(event({ method: "GET", headers: { origin: "https://evil.example.test" } }));
      assert.equal(res.statusCode, 403);
      assert.equal(res.body.includes(CHALLENGE), false);
    });
  }
});
