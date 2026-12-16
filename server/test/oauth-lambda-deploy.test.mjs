// 배포 스크립트 입력 검사 시험 (RPL-525). AWS를 부르기 전에 거부하는 경로만 본다. AWS 호출을 하지 않는다.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "deploy", "oauth-lambda-deploy.sh");

// 필수 입력을 채운 기본 환경. 시험마다 일부만 바꾼다.
function run(overrides = {}) {
  const env = {
    PATH: process.env.PATH,
    OAUTH_LAMBDA_ENABLE: "1",
    OAUTH_ISSUER: "https://oauth.example.com",
    OAUTH_RESOURCE_ID: "https://mcp.example.com/mcp",
    OAUTH_CLIENT_ID: "client-test-1",
    OAUTH_TOKEN_TABLE: "oauth-state",
    OAUTH_CONSENT_TABLE: "oauth-state",
    OAUTH_ACCOUNT_STATUS_TABLE: "account-status",
    OAUTH_PROVIDER_JWK_PARAM: "/oauth/provider-jwk",
    OAUTH_COOKIE_KEYS_PARAM: "/oauth/cookie-keys",
    ...overrides,
  };
  for (const k of Object.keys(env)) if (env[k] === undefined) delete env[k];
  return spawnSync("bash", [SCRIPT, "deploy", "--account", "123456789012", "--region", "ap-northeast-2", "--name", "oauth-lambda", "--enable"], {
    env,
    encoding: "utf8",
    timeout: 20000,
  });
}

test("배포 스크립트 문법이 맞다", () => {
  const r = spawnSync("bash", ["-n", SCRIPT], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
});

// FAIL→PASS: 이전 스크립트는 다른 테이블을 넣어도 AWS 단계까지 진행했다. 지금은 입력 검사에서 막는다.
test("OAUTH_CONSENT_TABLE과 OAUTH_TOKEN_TABLE이 다르면 AWS를 부르기 전에 거부한다", () => {
  const r = run({ OAUTH_CONSENT_TABLE: "other-consent-table" });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /같은 테이블이어야 합니다/);
  assert.doesNotMatch(r.stderr, /other-consent-table/, "테이블 이름 값은 출력하지 않는다");
});

// FAIL→PASS: 태그 키·값을 입력으로 받는다. 값 형식이 틀리면 AWS를 부르기 전에 거부한다.
test("태그 값 형식이 틀리면 AWS를 부르기 전에 거부한다", () => {
  const r = run({ OAUTH_TAG_VALUE: "bad value with space" });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /OAUTH_TAG_VALUE 형식이 올바르지 않습니다/);
});

test("태그 키에 따옴표가 있으면 AWS를 부르기 전에 거부한다", () => {
  const r = run({ OAUTH_TAG_KEY: 'Bad"Key' });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /OAUTH_TAG_KEY 형식이 올바르지 않습니다/);
});
