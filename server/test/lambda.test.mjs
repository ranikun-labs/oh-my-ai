// 람다 연결부 (RPL-292 4단계 준비): 함수 URL 이벤트(payload 2.0)를 받는 handler 검증.
// 실제 AWS는 호출하지 않는다. 이벤트 객체를 직접 만들어 handler를 부른다.
// 토큰·호스트는 이 파일의 고정 테스트 값뿐이다. 실제 값은 어디에도 쓰지 않는다.
import assert from "node:assert/strict";
import http from "node:http";
import { after, before, describe, test } from "node:test";
import { createHttpServer } from "../src/http.mjs";
import { createLambdaHandler, handler } from "../src/lambda.mjs";
import { MAX_BODY_BYTES } from "../src/request-guard.mjs";

const TOKEN = "test-only-lambda-token-0123456789";
const WRONG_TOKEN = "test-only-lambda-token-WRONG";
const HOST = "lambda-pilot.example.test";
const SOURCE_IP = "203.0.113.10";
const LIST_BODY = JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
const BASE_ENV = {
  REMOTE_HARNESS_PILOT_TOKEN: TOKEN,
  REMOTE_HARNESS_ALLOWED_HOSTS: HOST,
  XDG_CONFIG_HOME: "/nonexistent-rpl292-config", // 정책 파일 없음 → 두 경로 모두 같은 결과
};
const BASE_HEADERS = {
  "content-type": "application/json",
  accept: "application/json, text/event-stream",
  "mcp-protocol-version": "2025-06-18",
};

/** payload 2.0 함수 URL 이벤트를 만든다. 값이 undefined인 헤더는 뺀다. */
function event({
  method = "POST", rawPath = "/mcp", rawQueryString = "", headers = {}, body, isBase64Encoded = false,
  sourceIp = SOURCE_IP, authorization = undefined,
} = {}) {
  // authorization: null이면 헤더를 뺀다. 기본값은 맞는 토큰이다 (undefined는 기본값으로 바뀌므로 null을 쓴다).
  const auth = authorization === undefined ? `Bearer ${TOKEN}` : authorization;
  const merged = { host: HOST, ...BASE_HEADERS, authorization: auth ?? undefined, ...headers };
  const cleaned = Object.fromEntries(Object.entries(merged).filter(([, value]) => value !== undefined));
  return {
    version: "2.0",
    rawPath,
    rawQueryString,
    headers: cleaned,
    requestContext: { http: { method, path: rawPath, sourceIp } },
    body,
    isBase64Encoded,
  };
}

/** 응답 헤더를 소문자 키로 찾는다. */
function header(res, name) {
  const key = Object.keys(res.headers ?? {}).find(k => k.toLowerCase() === name.toLowerCase());
  return key === undefined ? undefined : res.headers[key];
}

function rpc(id, method, params = {}) {
  return JSON.stringify({ jsonrpc: "2.0", id, method, params });
}

describe("(a) fail closed: 설정이 불완전하면 모든 요청에 500 고정 문구", () => {
  const misconfigured = [
    ["토큰 환경변수 없음", { REMOTE_HARNESS_ALLOWED_HOSTS: HOST }],
    ["토큰이 빈 문자열", { ...BASE_ENV, REMOTE_HARNESS_PILOT_TOKEN: "" }],
    ["허용 호스트 환경변수 없음", { REMOTE_HARNESS_PILOT_TOKEN: TOKEN }],
    ["허용 호스트가 빈 문자열", { ...BASE_ENV, REMOTE_HARNESS_ALLOWED_HOSTS: "" }],
    ["루프백만 허용", { ...BASE_ENV, REMOTE_HARNESS_ALLOWED_HOSTS: "127.0.0.1,localhost" }],
    ["포트가 붙은 허용 호스트 항목", { ...BASE_ENV, REMOTE_HARNESS_ALLOWED_HOSTS: `${HOST}:443` }],
  ];

  for (const [label, env] of misconfigured) {
    test(`${label}: 생성은 던지지 않고, 요청은 500이며 설정값이 없다`, async () => {
      let run;
      assert.doesNotThrow(() => { run = createLambdaHandler(env); });
      const res = await run(event({ body: LIST_BODY }));
      assert.equal(res.statusCode, 500);
      assert.equal(JSON.parse(res.body).error.code, -32603);
      assert.equal(header(res, "Cache-Control"), "no-store");
      for (const secret of [TOKEN, HOST, "127.0.0.1", "localhost"]) {
        assert.equal(res.body.includes(secret), false, "응답 본문에 설정값이 들어 있으면 안 된다");
      }
    });
  }

  test("설정이 깨졌으면 GET이나 경로 오류도 같은 500이다 (검사 전에 멈춘다)", async () => {
    const run = createLambdaHandler({});
    for (const req of [event({ method: "GET" }), event({ rawPath: "/nope" })]) {
      const res = await run(req);
      assert.equal(res.statusCode, 500);
    }
  });

  test("exported handler는 함수다 (process.env로 만든 인스턴스)", () => {
    assert.equal(typeof handler, "function");
  });
});

describe("(b) 인증: 토큰이 없거나 틀리면 401, 본문은 파싱하지 않는다", () => {
  const run = createLambdaHandler(BASE_ENV);

  test("Authorization 없음 → 401 + WWW-Authenticate", async () => {
    const res = await run(event({ authorization: null, body: LIST_BODY }));
    assert.equal(res.statusCode, 401);
    assert.equal(header(res, "WWW-Authenticate"), 'Bearer realm="oh-my-ai"');
    assert.equal(JSON.parse(res.body).error.code, -32001);
  });

  test("틀린 토큰 → 401", async () => {
    const res = await run(event({ authorization: `Bearer ${WRONG_TOKEN}`, body: LIST_BODY }));
    assert.equal(res.statusCode, 401);
    assert.equal(header(res, "WWW-Authenticate"), 'Bearer realm="oh-my-ai"');
  });

  test("잘못된 JSON을 보내도 토큰이 없으면 400이 아니라 401", async () => {
    const res = await run(event({ authorization: null, body: "{not json" }));
    assert.equal(res.statusCode, 401);
  });

  test("잘못된 base64를 보내도 토큰이 틀리면 401", async () => {
    const res = await run(event({ authorization: `Bearer ${WRONG_TOKEN}`, body: "%%%not-base64%%%", isBase64Encoded: true }));
    assert.equal(res.statusCode, 401);
  });

  test("256KB를 넘는 본문이라도 토큰이 없으면 413이 아니라 401 (본문을 읽지 않는다)", async () => {
    const res = await run(event({ authorization: null, body: "x".repeat(MAX_BODY_BYTES + 1) }));
    assert.equal(res.statusCode, 401);
  });
});

describe("(c) 경로·Host·메서드 검사", () => {
  const run = createLambdaHandler(BASE_ENV);

  test("허용하지 않은 Host → 403", async () => {
    const res = await run(event({ headers: { host: "evil.example.test" }, body: LIST_BODY }));
    assert.equal(res.statusCode, 403);
  });

  test("허용하지 않은 Origin → 403", async () => {
    const res = await run(event({ headers: { origin: "https://evil.example.test" }, body: LIST_BODY }));
    assert.equal(res.statusCode, 403);
  });

  test("/mcp/ 같은 변형 경로 → 404", async () => {
    const res = await run(event({ rawPath: "/mcp/", body: LIST_BODY }));
    assert.equal(res.statusCode, 404);
  });

  test("다른 경로 → 404", async () => {
    const res = await run(event({ rawPath: "/other", body: LIST_BODY }));
    assert.equal(res.statusCode, 404);
  });

  test("GET과 DELETE는 405", async () => {
    for (const method of ["GET", "DELETE"]) {
      const res = await run(event({ method }));
      assert.equal(res.statusCode, 405, method);
    }
  });
});

describe("(d) 실제 바이트 크기 검사 (256 KB)", () => {
  const run = createLambdaHandler(BASE_ENV);
  const padded = (size) => LIST_BODY + " ".repeat(size - LIST_BODY.length);

  test("Content-Length 없이 256 KB를 1바이트 넘으면 413", async () => {
    const res = await run(event({ body: "a".repeat(MAX_BODY_BYTES + 1) }));
    assert.equal(res.statusCode, 413);
    assert.equal(JSON.parse(res.body).error.code, -32600);
  });

  test("base64로 보낸 본문도 디코딩한 바이트 수로 413 판정", async () => {
    const body = Buffer.alloc(MAX_BODY_BYTES + 1, 0x20).toString("base64");
    const res = await run(event({ body, isBase64Encoded: true }));
    assert.equal(res.statusCode, 413);
  });

  test("Content-Length가 거짓(작게 적음)이어도 실제 바이트로 413", async () => {
    const res = await run(event({ headers: { "content-length": "10" }, body: padded(MAX_BODY_BYTES + 1) }));
    assert.equal(res.statusCode, 413);
  });

  test("Content-Length가 256 KB를 넘으면 본문을 보지 않고 413", async () => {
    const res = await run(event({ headers: { "content-length": String(MAX_BODY_BYTES + 1) }, body: LIST_BODY }));
    assert.equal(res.statusCode, 413);
  });

  test("정확히 256 KB는 통과한다 (경계값)", async () => {
    const res = await run(event({ body: padded(MAX_BODY_BYTES) }));
    assert.equal(res.statusCode, 200);
  });
});

describe("(e) 로컬 HTTP 서버와 같은 MCP 결과", () => {
  let localServer;
  let localPort;
  let lambdaRun;

  before(async () => {
    localServer = createHttpServer({ env: BASE_ENV, pilotToken: TOKEN, allowedHosts: [HOST] });
    await new Promise(resolve => localServer.listen(0, "127.0.0.1", resolve));
    localPort = localServer.address().port;
    lambdaRun = createLambdaHandler(BASE_ENV);
  });
  after(() => new Promise(resolve => localServer.close(resolve)));

  function localRpc(payload) {
    return new Promise((resolve, reject) => {
      const data = Buffer.from(payload, "utf8");
      const req = http.request({
        host: "127.0.0.1",
        port: localPort,
        path: "/mcp",
        method: "POST",
        headers: {
          Host: HOST,
          Authorization: `Bearer ${TOKEN}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "MCP-Protocol-Version": "2025-06-18",
          "Content-Length": data.length,
        },
      }, res => {
        let text = "";
        res.on("data", chunk => { text += chunk; });
        res.on("end", () => resolve({ status: res.statusCode, body: JSON.parse(text) }));
      });
      req.on("error", reject);
      req.end(data);
    });
  }

  const calls = [
    ["initialize", 1, "initialize", {
      protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "lambda-test", version: "0.0.0" },
    }],
    ["tools/list", 2, "tools/list", {}],
    ["tools/call model_policy", 3, "tools/call", {
      name: "model_policy",
      arguments: { operation: "default", role: "review", runtime: "codex", risk: "high" },
    }],
  ];

  for (const [label, id, method, params] of calls) {
    test(`${label}: JSON-RPC result가 로컬 서버와 deepEqual`, async () => {
      const payload = rpc(id, method, params);
      const local = await localRpc(payload);
      const lambda = await lambdaRun(event({ body: payload }));
      assert.equal(local.status, 200);
      assert.equal(lambda.statusCode, 200);
      const lambdaBody = JSON.parse(lambda.body);
      assert.equal(lambdaBody.jsonrpc, "2.0");
      assert.equal(lambdaBody.id, id);
      assert.deepEqual(lambdaBody.result, local.body.result);
      assert.equal(header(lambda, "Cache-Control"), "no-store");
    });
  }

  test("base64로 보낸 tools/list도 같은 결과", async () => {
    const lambda = await lambdaRun(event({ body: Buffer.from(LIST_BODY).toString("base64"), isBase64Encoded: true }));
    assert.equal(lambda.statusCode, 200);
    const local = await localRpc(LIST_BODY);
    assert.deepEqual(JSON.parse(lambda.body).result, local.body.result);
  });
});

describe("(f) IP별 한도 (21번째 요청 429)", () => {
  test("같은 IP의 21번째 요청은 429, 다른 IP는 그대로 통과한다", async () => {
    // 시계를 고정해 1분 창이 바뀌어 카운터가 초기화되는 일을 막는다.
    const run = createLambdaHandler(BASE_ENV, { requestLimit: { now: () => 0 } });
    for (let i = 1; i <= 20; i += 1) {
      const res = await run(event({ body: LIST_BODY }));
      assert.equal(res.statusCode, 200, `요청 ${i}`);
    }
    const limited = await run(event({ body: LIST_BODY }));
    assert.equal(limited.statusCode, 429);
    assert.equal(JSON.parse(limited.body).error.code, -32002);
    assert.ok(header(limited, "Retry-After"));

    const other = await run(event({ body: LIST_BODY, sourceIp: "198.51.100.7" }));
    assert.equal(other.statusCode, 200);
  });
});

describe("(g) 토큰 값은 어떤 응답에도 나오지 않는다", () => {
  test("성공·인증 실패·검사 실패·본문 오류 응답 어디에도 토큰(정답·오답)이 없다", async () => {
    const run = createLambdaHandler(BASE_ENV);
    const responses = [
      await run(event({ body: LIST_BODY })),
      await run(event({ authorization: `Bearer ${WRONG_TOKEN}`, body: LIST_BODY })),
      await run(event({ headers: { host: "evil.example.test" }, body: LIST_BODY })),
      await run(event({ body: "{bad" })),
      await run(event({ body: "a".repeat(MAX_BODY_BYTES + 1) })),
      await run(event({ method: "GET" })),
    ];
    const misconfigured = await createLambdaHandler({ REMOTE_HARNESS_PILOT_TOKEN: TOKEN })(event({ body: LIST_BODY }));
    responses.push(misconfigured);
    for (const res of responses) {
      const text = JSON.stringify(res);
      assert.equal(text.includes(TOKEN), false);
      assert.equal(text.includes(WRONG_TOKEN), false);
    }
  });
});
