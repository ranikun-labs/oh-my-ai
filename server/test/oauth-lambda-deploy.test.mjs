// 배포 스크립트 시험 (RPL-525). 입력 검사 거부 경로와 로그 그룹 쓰기 금지를 본다. 실제 AWS를 부르지 않는다.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, chmodSync, existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "deploy", "oauth-lambda-deploy.sh");

// 필수 입력을 채운 기본 환경. 시험마다 일부만 바꾼다.
function baseEnv(overrides = {}) {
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
  return env;
}

const DEPLOY_ARGS = ["deploy", "--account", "123456789012", "--region", "ap-northeast-2", "--name", "oauth-lambda", "--enable"];

function run(overrides = {}) {
  return spawnSync("bash", [SCRIPT, ...DEPLOY_ARGS], { env: baseEnv(overrides), encoding: "utf8", timeout: 20000 });
}

// 가짜 aws. 모든 호출을 기록하고, 사전 점검 조회에는 DEV 실측에 맞는 답을 준다(역할 태그 RanikunRuntime=password-dev).
const FAKE_AWS = `#!/usr/bin/env bash
echo "$*" >> "$FAKE_AWS_LOG"
if [ "$1" = "--region" ]; then shift 2; fi
case "$1 $2" in
  "sts get-caller-identity") echo 123456789012 ;;
  "lambda get-function-configuration"|"lambda get-function-url-config") echo "ResourceNotFoundException" >&2; exit 254 ;;
  "iam get-role") echo "arn:aws:iam::123456789012:role/oauth-lambda-ap-northeast-2-exec" ;;
  "iam list-role-tags") echo "password-dev" ;;
  "logs describe-log-groups") if [ "$FAKE_LOG_GROUP" = "1" ]; then echo "/aws/lambda/oauth-lambda"; fi ;;
  "logs list-tags-for-resource") echo "password-dev" ;;
  *) echo "unexpected: $*" >&2; exit 1 ;;
esac
`;

function runWithFakeAws({ logGroupExists }) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "oauth-deploy-fake-"));
  const awsPath = path.join(dir, "aws");
  writeFileSync(awsPath, FAKE_AWS);
  chmodSync(awsPath, 0o755);
  const logFile = path.join(dir, "calls.log");
  const r = spawnSync("bash", [SCRIPT, ...DEPLOY_ARGS], {
    env: baseEnv({ PATH: `${dir}:${process.env.PATH}`, FAKE_AWS_LOG: logFile, FAKE_LOG_GROUP: logGroupExists ? "1" : "0" }),
    encoding: "utf8",
    timeout: 20000,
  });
  const calls = existsSync(logFile) ? readFileSync(logFile, "utf8") : "";
  return { r, calls };
}

const LOG_WRITE = /logs (create-log-group|put-retention-policy|tag-resource|untag-resource|delete-log-group)/;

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

// FAIL→PASS: 이전 스크립트는 그룹이 없으면 create-log-group을 불렀다. 지금은 아무것도 바꾸지 않고 Terraform 안내로 중단한다.
test("로그 그룹이 없으면 아무 쓰기도 하지 않고 Terraform 안내로 중단한다", () => {
  const { r, calls } = runWithFakeAws({ logGroupExists: false });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /Terraform이 먼저 만들어야/);
  assert.doesNotMatch(calls, LOG_WRITE, `쓰기 호출이 있었다:\n${calls}`);
});

// 가드: 그룹이 있으면 읽기 확인만 하고 쓰기 명령을 부르지 않는다.
test("로그 그룹이 있어도 생성·보존 기간·태그 쓰기 명령을 부르지 않는다", () => {
  const { calls } = runWithFakeAws({ logGroupExists: true });
  assert.doesNotMatch(calls, LOG_WRITE, `쓰기 호출이 있었다:\n${calls}`);
});

// FAIL→PASS: 기본 함수 이름이 DEV 실제 대상(dev-platform-oauth)이어야 한다. --name을 생략한 실행 계획이 그 이름으로 조회하는지 본다.
test("--name을 생략하면 기본 함수 dev-platform-oauth를 대상으로 사전 점검한다", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "oauth-deploy-default-"));
  const awsPath = path.join(dir, "aws");
  writeFileSync(awsPath, FAKE_AWS);
  chmodSync(awsPath, 0o755);
  const logFile = path.join(dir, "calls.log");
  spawnSync("bash", [SCRIPT, "deploy", "--account", "123456789012", "--region", "ap-northeast-2", "--enable"], {
    env: baseEnv({ PATH: `${dir}:${process.env.PATH}`, FAKE_AWS_LOG: logFile, FAKE_LOG_GROUP: "1", OAUTH_EXEC_ROLE: "dev-platform-oauth-exec" }),
    encoding: "utf8",
    timeout: 20000,
  });
  const calls = existsSync(logFile) ? readFileSync(logFile, "utf8") : "";
  assert.match(calls, /lambda get-function-configuration --function-name dev-platform-oauth /, calls);
  assert.match(calls, /iam get-role --role-name dev-platform-oauth-exec /, calls);
  assert.match(calls, /logs describe-log-groups --log-group-name-prefix \/aws\/lambda\/dev-platform-oauth /, calls);
  assert.doesNotMatch(calls, /ranikun-remote-harness-pilot-oauth/);
  assert.doesNotMatch(calls, LOG_WRITE, `쓰기 호출이 있었다:\n${calls}`);
});
