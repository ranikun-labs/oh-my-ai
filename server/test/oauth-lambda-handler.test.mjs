// OAuth Lambda 배포 진입점(lambda-handler.mjs) 연결 테스트 (RPL-521, RPL-448 조립 연결).
// 가짜 의존성과 가짜 조립 함수만 쓴다. AWS·SSM을 호출하지 않는다.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { createOAuthLambdaEntry } from "../oauth/lambda-handler.mjs";

const ENV = {
  OAUTH_ISSUER: "https://auth.example.test",
  OAUTH_RESOURCE_ID: "https://mcp.example.test/mcp",
  OAUTH_CLIENT_ID: "client-test-1",
  OAUTH_TOKEN_TABLE: "oauth-token-test",
  OAUTH_ACCOUNT_STATUS_TABLE: "oauth-status-test",
  OAUTH_CONSENT_TABLE: "oauth-consent-test",
  OAUTH_PROVIDER_JWK_PARAM: "/test/oauth/jwk",
  OAUTH_COOKIE_KEYS_PARAM: "/test/oauth/cookie",
};
const SECRET_VALUE = "SECRET-VALUE-DO-NOT-LOG";

function fakeDeps() {
  const calls = { loadDeps: 0 };
  const deps = async () => {
    calls.loadDeps += 1;
    return { dynamoClient: { send: async () => ({}) }, commands: {}, getParameter: async () => SECRET_VALUE, syncState: () => "synced" };
  };
  return { deps, calls };
}

function recordingAssemble(sentinel = { statusCode: 200, body: "assembled" }) {
  const calls = { assemble: 0, env: null, deps: null };
  const assemble = async (env, deps) => {
    calls.assemble += 1;
    calls.env = env;
    calls.deps = deps;
    return { handler: async () => sentinel, service: {} };
  };
  return { assemble, calls };
}

describe("OAuth Lambda 진입점: 설정 누락은 503으로 닫힌다", () => {
  test("필수 환경변수가 하나라도 없으면 503 OAuthUnavailable이고 의존성을 만들지 않는다", async () => {
    for (const missing of Object.keys(ENV)) {
      const env = { ...ENV };
      delete env[missing];
      const { deps, calls: dc } = fakeDeps();
      const { assemble, calls: ac } = recordingAssemble();
      const entry = createOAuthLambdaEntry({ env, loadDeps: deps, assemble });
      const res = await entry({}, {});
      assert.equal(res.statusCode, 503, `missing ${missing}`);
      assert.equal(JSON.parse(res.body).error, "OAuthUnavailable");
      assert.equal(dc.loadDeps, 0, `loadDeps must not run when ${missing} is missing`);
      assert.equal(ac.assemble, 0);
    }
  });

  test("빈 문자열 환경변수도 누락으로 본다", async () => {
    const { deps, calls: dc } = fakeDeps();
    const { assemble } = recordingAssemble();
    const entry = createOAuthLambdaEntry({ env: { ...ENV, OAUTH_CLIENT_ID: "   " }, loadDeps: deps, assemble });
    const res = await entry({}, {});
    assert.equal(res.statusCode, 503);
    assert.equal(dc.loadDeps, 0);
  });

  test("503 응답과 실패 경로에 설정 값이 나타나지 않는다", async () => {
    const env = { ...ENV, OAUTH_CLIENT_ID: undefined };
    const entry = createOAuthLambdaEntry({ env, loadDeps: async () => { throw new Error(SECRET_VALUE); }, assemble: async () => { throw new Error(SECRET_VALUE); } });
    const res = await entry({}, {});
    assert.equal(res.statusCode, 503);
    assert.ok(!res.body.includes(SECRET_VALUE));
    assert.ok(!res.body.includes(ENV.OAUTH_TOKEN_TABLE));
  });
});

describe("OAuth Lambda 진입점: 설정이 모두 있으면 조립 결과로 위임한다", () => {
  test("모든 값이 있으면 조립 핸들러에 요청을 그대로 넘기고 503이 아니다", async () => {
    const { deps } = fakeDeps();
    const { assemble, calls } = recordingAssemble({ statusCode: 200, body: "assembled" });
    const entry = createOAuthLambdaEntry({ env: ENV, loadDeps: deps, assemble });
    const res = await entry({ rawPath: "/x" }, {});
    assert.equal(res.statusCode, 200);
    assert.equal(res.body, "assembled");
    assert.equal(calls.assemble, 1);
    assert.equal(calls.env, ENV);
  });

  test("콜드 스타트 조립은 한 번만 일어난다(여러 요청이 같은 조립 결과를 쓴다)", async () => {
    const { deps, calls: dc } = fakeDeps();
    const { assemble, calls: ac } = recordingAssemble();
    const entry = createOAuthLambdaEntry({ env: ENV, loadDeps: deps, assemble });
    await Promise.all([entry({}, {}), entry({}, {}), entry({}, {})]);
    await entry({}, {});
    assert.equal(ac.assemble, 1);
    assert.equal(dc.loadDeps, 1);
  });

  test("조립 실패는 503으로 닫고 캐시하지 않아 다음 요청이 다시 조립한다", async () => {
    const { deps } = fakeDeps();
    let attempts = 0;
    const assemble = async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("transient");
      return { handler: async () => ({ statusCode: 200, body: "ok" }), service: null };
    };
    const entry = createOAuthLambdaEntry({ env: ENV, loadDeps: deps, assemble });
    const first = await entry({}, {});
    assert.equal(first.statusCode, 503);
    const second = await entry({}, {});
    assert.equal(second.statusCode, 200);
    assert.equal(attempts, 2);
  });
});

describe("D472-R9-m01 · 실패 결과(service 없음)는 캐시하지 않는다", () => {
  test("조립이 service 없이 503 핸들러만 돌려주면 다음 요청이 다시 조립한다", async () => {
    const { deps } = fakeDeps();
    let calls = 0;
    const assemble = async () => {
      calls += 1;
      // 1회차: 설정 실패(service 없음, 503 핸들러). 2회차: 정상 조립.
      if (calls === 1) return { handler: async () => ({ statusCode: 503, body: "{}" }), service: null };
      return { handler: async () => ({ statusCode: 200, body: "ok" }), service: {} };
    };
    const entry = createOAuthLambdaEntry({ env: ENV, loadDeps: deps, assemble });
    const first = await entry({}, {});
    assert.equal(first.statusCode, 503);
    const second = await entry({}, {});
    assert.equal(second.statusCode, 200, "실패 결과가 캐시되면 이 요청도 503이 된다");
    const third = await entry({}, {});
    assert.equal(third.statusCode, 200);
    assert.equal(calls, 2, "성공 뒤에는 다시 조립하지 않는다");
  });
});
