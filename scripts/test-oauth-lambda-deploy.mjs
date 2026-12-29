#!/usr/bin/env node
// server/deploy/oauth-lambda-deploy.sh 단위 시험 (RPL-521 part 2). 실제 AWS·npm 네트워크를 쓰지 않는다.
// PATH 앞에 가짜 aws·npm·zip을 두고 호출 인자를 기록한다. 환경변수 값은 시험용 가짜 문자열이다.
// 공개 URL 생성, IAM 쓰기, 동시 실행 설정 호출이 0건인지 확인하는 것이 핵심이다.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { test } from "node:test";

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, "..");
const SCRIPT = path.join(ROOT, "server", "deploy", "oauth-lambda-deploy.sh");
const MCP_SCRIPT = path.join(ROOT, "server", "deploy", "lambda-pilot.sh");
const ENTRY = path.join(ROOT, "server", "oauth", "lambda-handler.mjs");
const NAME = "dev-platform-oauth";
const REGION = "ap-northeast-2";
const ROLE = `${NAME}-exec`; // Terraform 역할 이름, 리전 없음
const LOG_GROUP = `/aws/lambda/${NAME}`;
const ACCOUNT = "123456789012"; // 시험용 예시 계정 ID
const HANDLER = "server/oauth/lambda-handler.handler";
const TABLE_TOKEN = "test-oauth-state-table";
const TABLE_ACCOUNT = "test-account-status-table";
const RESOURCE_ID = "https://mcp.example.invalid/mcp";
const TABLE_CONSENT = "test-consent-table";
const CLIENT_ID = "test-public-client";
const JWK_PARAM = "/test/oauth/provider-jwk";
const COOKIE_PARAM = "/test/oauth/cookie-keys";
const ORIGIN = "https://oauth.example.invalid";
const RETURN_URL = "https://app.example.invalid/settings";
const ISSUER_DEFAULT = "https://oauth.devai.ranikunlabs.com";
const REQUIRED_ENV = ["OAUTH_ISSUER", "OAUTH_RESOURCE_ID", "OAUTH_CLIENT_ID", "OAUTH_TOKEN_TABLE", "OAUTH_ACCOUNT_STATUS_TABLE", "OAUTH_CONSENT_TABLE", "OAUTH_PROVIDER_JWK_PARAM", "OAUTH_COOKIE_KEYS_PARAM", "OAUTH_CONSENT_PATH", "OAUTH_IDENTITY_LOGIN_URL", "OAUTH_HANDOFF_TABLE"];
// RPL-447 G3 로그인 설정 예시값(시험 전용 example 도메인. 운영 값은 코드·커밋에 넣지 않는다).
const CONSENT_PATH = "/oauth/interaction";
const IDENTITY_LOGIN_URL = "https://identity.example.invalid/login";
const TABLE_HANDOFF = "test-handoff-table";
const HEAD_SHA = spawnSync("git", ["-C", ROOT, "rev-parse", "HEAD"], { encoding: "utf8" }).stdout.trim();

// 가짜 aws. 호출 줄을 기록하고, 상태는 $FAKE_STATE 아래 표식 파일로 흉내 낸다.
// 주의: JS 템플릿 문자열이므로 중괄호 치환과 백틱을 쓰지 않는다.
const FAKE_AWS = `#!/usr/bin/env bash
S="$FAKE_STATE"
echo "CALL $*" >> "$FAKE_LOG"
for a in "$@"; do
  case "$a" in
    file://*)
      f=$(printf '%s' "$a" | sed 's|^file://||')
      if [ -f "$f" ] && grep -q OAUTH_TOKEN_TABLE "$f"; then cp "$f" "$S/last-env.json"; fi ;;
  esac
done
REG=""
while [ "$1" = "--profile" ] || [ "$1" = "--region" ]; do
  if [ "$1" = "--region" ]; then REG="$2"; fi
  shift 2
done
SVC="$1"; SUB="$2"
fail() { echo "$1" >&2; exit 254; }
store_desc() {
  if [ "$FAKE_DESC_STICKY" = "1" ]; then return 0; fi
  prev=""
  for a in "$@"; do if [ "$prev" = "--description" ]; then printf '%s' "$a" > "$S/desc"; fi; prev="$a"; done
}
fn_exists() { [ "$FAKE_FN_EXISTS" = "1" ] || [ -f "$S/fn" ]; }
url_exists() { [ "$FAKE_URL" = "1" ] || [ -f "$S/url" ]; }
role_exists() { [ "$FAKE_ROLE_EXISTS" = "1" ] || [ -f "$S/role" ]; }
if [ "$SVC" = sts ]; then echo "$FAKE_ACCOUNT"; exit 0; fi
case "$SVC:$SUB" in
  lambda:get-function-configuration)
    if ! fn_exists; then fail ResourceNotFoundException; fi
    case "$*" in
      *Environment.Error*) if [ -f "$S/env-error" ]; then cat "$S/env-error"; else echo None; fi ;;
      *Environment.Variables.*)
        for a in "$@"; do
          case "$a" in Environment.Variables.*) k=$(printf '%s' "$a" | sed 's|^Environment.Variables.||') ;; esac
        done
        if [ -f "$S/cur-$k" ]; then cat "$S/cur-$k"; else echo None; fi ;;
      *FunctionArn*) echo "arn:aws:lambda:$REG:$FAKE_ACCOUNT:function:$FAKE_FN_NAME" ;;
      *Description*) if [ -f "$S/desc" ]; then cat "$S/desc"; else echo "$FAKE_DESC"; fi ;;
      *) echo "Active" ;;
    esac ;;
  lambda:list-tags)
    echo "$FAKE_FN_TAG_VALUE" ;;
  lambda:get-function-url-config)
    if ! url_exists; then fail ResourceNotFoundException; fi
    echo "https://abc123.lambda-url.ap-northeast-2.on.aws/" ;;
  lambda:create-function)
    touch "$S/fn"; store_desc "$@"; echo '{}' ;;
  lambda:update-function-code)
    echo '{}' ;;
  lambda:update-function-configuration)
    store_desc "$@"; echo '{}' ;;
  lambda:wait)
    : ;;
  lambda:create-function-url-config)
    touch "$S/url"; echo '{}' ;;
  lambda:add-permission|lambda:put-function-concurrency)
    : ;;
  iam:get-role)
    if ! role_exists; then fail NoSuchEntity; fi
    case "$*" in *Role.Arn*) echo "arn:aws:iam::$FAKE_ACCOUNT:role/$FAKE_ROLE_NAME" ;; esac ;;
  iam:list-role-tags)
    echo "$FAKE_ROLE_TAG_VALUE" ;;
  iam:create-role|iam:put-role-policy)
    touch "$S/iam-write-called" ;;
  logs:describe-log-groups)
    case "$*" in
      *retentionInDays*) if [ -f "$S/lg" ]; then echo "$FAKE_LOG_RET"; fi ;;
      *) if [ -f "$S/lg" ]; then echo "$FAKE_LOG_GROUP"; fi ;;
    esac ;;
  logs:list-tags-for-resource)
    echo "$FAKE_LOG_TAG_VALUE" ;;
  logs:create-log-group)
    touch "$S/lg" ;;
  logs:put-retention-policy)
    if [ -n "$FAKE_RET_FAIL" ]; then echo "fake retention failure" >&2; exit 1; fi
    : ;;
  *) echo "unexpected call $SVC $SUB" >&2; exit 2 ;;
esac
exit 0
`;

// 가짜 npm. 배포 점검(smoke)이 server/oauth/*.mjs를 모두 읽으므로, 정적 import되는 외부 패키지(oidc-provider)만
// 이름 자리를 채운 스텁으로 둔다. 실제 패키지는 받지 않는다. @aws-sdk는 함수 안 동적 import라 스텁이 필요 없다.
const FAKE_NPM = `#!/usr/bin/env bash
echo "NPM $*" >> "$FAKE_LOG"
mkdir -p node_modules/oidc-provider
echo '{"name":"oidc-provider","version":"0.0.0-test","main":"index.mjs"}' > node_modules/oidc-provider/package.json
cat > node_modules/oidc-provider/index.mjs <<'STUB'
const cache = new Map();
export const errors = new Proxy({}, { get: (_t, name) => { if (!cache.has(name)) cache.set(name, class extends Error {}); return cache.get(name); } });
export const interactionPolicy = { base: () => ({ get: () => ({ checks: { add() {} } }) }), Check: class {} };
export default class Provider {}
STUB
`;

const FAKE_ZIP = `#!/usr/bin/env bash
echo "ZIP $*" >> "$FAKE_LOG"
out=""
for a in "$@"; do
  case "$a" in -*) ;; *) if [ -z "$out" ]; then out="$a"; fi ;; esac
done
echo fake-zip > "$out"
`;

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oauth-lambda-deploy-test-"));
  const bin = path.join(dir, "bin");
  const state = path.join(dir, "state");
  fs.mkdirSync(bin);
  fs.mkdirSync(state);
  for (const [name, body] of [["aws", FAKE_AWS], ["npm", FAKE_NPM], ["zip", FAKE_ZIP]]) {
    fs.writeFileSync(path.join(bin, name), body, { mode: 0o755 });
  }
  return { dir, bin, state, log: path.join(dir, "calls.log") };
}

function seed(ctx, marks) {
  for (const mark of marks) fs.writeFileSync(path.join(ctx.state, mark), "");
}

function run(ctx, args, { enable = true, fnExists = 0, url = 0, roleExists = 1, extraEnv = {}, omitEnv = [], account = ACCOUNT, script = SCRIPT, logRetention = "14", retentionFail = "" } = {}) {
  const env = {
    PATH: `${ctx.bin}:${process.env.PATH}`,
    HOME: ctx.dir,
    TMPDIR: ctx.dir,
    FAKE_LOG: ctx.log,
    FAKE_STATE: ctx.state,
    FAKE_ACCOUNT: account,
    FAKE_FN_NAME: NAME,
    FAKE_FN_EXISTS: String(fnExists),
    FAKE_URL: String(url),
    FAKE_ROLE_EXISTS: String(roleExists),
    FAKE_ROLE_NAME: ROLE,
    FAKE_ROLE_TAG_VALUE: "password-dev",
    FAKE_FN_TAG_VALUE: "password-dev",
    FAKE_LOG_TAG_VALUE: "password-dev",
    FAKE_LOG_GROUP: LOG_GROUP,
    FAKE_LOG_RET: logRetention,
    FAKE_RET_FAIL: retentionFail,
    FAKE_DESC: `src=${HEAD_SHA}`,
    FAKE_DESC_STICKY: "0",
    OAUTH_TOKEN_TABLE: TABLE_TOKEN,
    OAUTH_ACCOUNT_STATUS_TABLE: TABLE_ACCOUNT,
    OAUTH_RESOURCE_ID: RESOURCE_ID,
    OAUTH_CLIENT_ID: CLIENT_ID,
    OAUTH_CONSENT_TABLE: TABLE_CONSENT,
    OAUTH_PROVIDER_JWK_PARAM: JWK_PARAM,
    OAUTH_COOKIE_KEYS_PARAM: COOKIE_PARAM,
    OAUTH_CONSENT_PATH: CONSENT_PATH,
    OAUTH_IDENTITY_LOGIN_URL: IDENTITY_LOGIN_URL,
    OAUTH_HANDOFF_TABLE: TABLE_HANDOFF,
    ...extraEnv,
  };
  for (const k of omitEnv) delete env[k];
  // 켜짐은 --enable 인자로 준다. OFF 시험은 인자와 환경변수 모두 없는 상태를 만든다.
  const cliArgs = enable ? [args[0], "--enable", ...args.slice(1)] : args;
  const result = spawnSync("bash", [script, ...cliArgs], { env, encoding: "utf8" });
  const calls = fs.existsSync(ctx.log) ? fs.readFileSync(ctx.log, "utf8") : "";
  return { status: result.status, stdout: result.stdout, stderr: result.stderr, calls };
}

const writeCalls = /CALL .* (create-function|update-function-code|update-function-configuration|create-log-group|put-retention-policy|create-function-url-config|add-permission|put-function-concurrency|remove-permission|delete-function|delete-function-url-config|create-role|put-role-policy|delete-role|delete-role-policy|tag-role|untag-role|update-role|attach-role-policy)\b/;
const iamWriteCall = / iam (create|put|delete|attach|detach|tag|untag|update)-[a-z-]+/;
const urlOrConcurrencyCall = /CALL .* (create-function-url-config|update-function-url-config|add-permission|put-function-concurrency|get-function-concurrency)\b/;

test("OFF: --enable도 OAUTH_LAMBDA_ENABLE=1도 없으면 AWS를 한 번도 부르지 않고 0으로 끝난다", () => {
  const ctx = setup();
  const r = run(ctx, ["deploy", "--account", ACCOUNT], { enable: false });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.calls, "");
  assert.match(r.stderr, /꺼짐/);
});

test("OFF: OAUTH_LAMBDA_ENABLE이 1이 아니면(true 등) 꺼진 상태로 본다", () => {
  const ctx = setup();
  const r = run(ctx, ["deploy", "--account", ACCOUNT], { enable: false, extraEnv: { OAUTH_LAMBDA_ENABLE: "true" } });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.calls, "");
});

test("ON 생성: create-function은 한 번, 핸들러는 server/oauth/lambda-handler.handler, 이름은 OAuth 전용이다", () => {
  const ctx = setup();
  const r = run(ctx, ["deploy", "--account", ACCOUNT]);
  assert.equal(r.status, 0, r.stderr);
  const creates = r.calls.split("\n").filter((l) => / lambda create-function /.test(l));
  assert.equal(creates.length, 1);
  assert.match(creates[0], new RegExp(`--function-name ${NAME}\\b`));
  assert.match(creates[0], new RegExp(`--handler ${HANDLER.replaceAll(".", "\\.")}\\b`));
  assert.doesNotMatch(r.calls, / lambda update-function-code/);
  assert.match(r.calls, / logs create-log-group /);
});

test("ON 생성: 공개 URL·공개 권한·동시 실행·IAM 쓰기 호출이 0건이다", () => {
  const ctx = setup();
  const r = run(ctx, ["deploy", "--account", ACCOUNT]);
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.calls, urlOrConcurrencyCall);
  assert.doesNotMatch(r.calls, iamWriteCall);
  assert.equal(fs.existsSync(path.join(ctx.state, "url")), false);
  assert.equal(fs.existsSync(path.join(ctx.state, "iam-write-called")), false);
});

test("ON 재실행: 함수가 있으면 create 대신 update를 쓰고, 공개 URL 호출은 여전히 0건이다", () => {
  const ctx = setup();
  const r = run(ctx, ["deploy", "--account", ACCOUNT], { fnExists: 1 });
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.calls, / lambda create-function /);
  assert.match(r.calls, / lambda update-function-code /);
  assert.match(r.calls, / lambda update-function-configuration .*--handler server\/oauth\/lambda-handler\.handler/);
  assert.doesNotMatch(r.calls, urlOrConcurrencyCall);
  assert.doesNotMatch(r.calls, iamWriteCall);
});

test("ON: 함수에 공개 URL이 이미 있으면 아무것도 바꾸지 않고 중단한다", () => {
  const ctx = setup();
  const r = run(ctx, ["deploy", "--account", ACCOUNT], { fnExists: 1, url: 1 });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /공개 Function URL이 있습니다/);
  assert.doesNotMatch(r.calls, / lambda (create-function|update-function-code|update-function-configuration) /);
  assert.doesNotMatch(r.calls, / logs create-log-group /);
});

test("ON: 실행 역할이 없으면 IAM·함수·로그 쓰기 전에 중단한다", () => {
  const ctx = setup();
  const r = run(ctx, ["deploy", "--account", ACCOUNT], { roleExists: 0 });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /OAUTH-LAMBDA\.md/);
  assert.doesNotMatch(r.calls, writeCalls);
  assert.doesNotMatch(r.calls, iamWriteCall);
});

test("ON: 실행 역할 소유 태그가 다르면 쓰기 전에 중단한다", () => {
  const ctx = setup();
  const r = run(ctx, ["deploy", "--account", ACCOUNT], { roleExists: 1, extraEnv: { FAKE_ROLE_TAG_VALUE: "" } });
  assert.notEqual(r.status, 0);
  assert.doesNotMatch(r.calls, writeCalls);
});

test("ON: 실행 역할의 RanikunRuntime 태그 값이 다르면 쓰기 전에 중단한다(R10 Owner 확인 태그)", () => {
  const ctx = setup();
  const r = run(ctx, ["deploy", "--account", ACCOUNT], { roleExists: 1, extraEnv: { FAKE_ROLE_TAG_VALUE: "password-prod" } });
  assert.notEqual(r.status, 0);
  assert.doesNotMatch(r.calls, writeCalls);
});

test("ON: 소유 태그 키·값을 환경변수로 바꾸면 AWS를 부르지 않고 중단한다(O472-R11-M03)", () => {
  const ctx = setup();
  const r = run(ctx, ["deploy", "--account", ACCOUNT], { extraEnv: { OAUTH_TAG_VALUE: "other-owner" } });
  assert.notEqual(r.status, 0);
  assert.equal(r.calls, "", "AWS 호출이 한 건도 없어야 한다");
  const r2 = run(ctx, ["deploy", "--account", ACCOUNT], { extraEnv: { OAUTH_TAG_KEY: "Other" } });
  assert.notEqual(r2.status, 0);
  assert.equal(r2.calls, "");
});

test("ON: 함수 이름을 --name으로 바꾸면 AWS를 부르지 않고 중단한다(O472-R11-M03)", () => {
  const ctx = setup();
  const r = run(ctx, ["deploy", "--account", ACCOUNT, "--name", "other-fn"]);
  assert.notEqual(r.status, 0);
  assert.equal(r.calls, "");
});

test("ON: 함수 이름을 LAMBDA_PILOT_OAUTH_NAME으로 바꾸면 AWS를 부르지 않고 중단한다(O472-R11-M03)", () => {
  const ctx = setup();
  const r = run(ctx, ["deploy", "--account", ACCOUNT], { extraEnv: { LAMBDA_PILOT_OAUTH_NAME: "other-fn" } });
  assert.notEqual(r.status, 0);
  assert.equal(r.calls, "");
});

test("ON: 기존 함수의 소유 태그가 다르면 update·생성 전에 중단한다", () => {
  const ctx = setup();
  const r = run(ctx, ["deploy", "--account", ACCOUNT], { fnExists: 1, extraEnv: { FAKE_FN_TAG_VALUE: "manual" } });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /소유 태그/);
  assert.doesNotMatch(r.calls, writeCalls);
});

test("ON: 계정이 다르면 AWS 쓰기 전에 중단한다", () => {
  const ctx = setup();
  const r = run(ctx, ["deploy", "--account", ACCOUNT], { account: "999999999999" });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /계정이 기대값과 다릅니다/);
  assert.doesNotMatch(r.calls, writeCalls);
});

test("ON: 환경변수가 하나라도 없으면 AWS를 한 번도 부르지 않고 중단한다", () => {
  // OAUTH_ISSUER·OAUTH_CONSENT_TABLE은 기본값이 있어 빠져도 중단하지 않는다(별도 테스트).
  for (const missing of REQUIRED_ENV.filter((n) => n !== "OAUTH_ISSUER" && n !== "OAUTH_CONSENT_TABLE")) {
    const ctx = setup();
    const r = run(ctx, ["deploy", "--account", ACCOUNT], { omitEnv: [missing] });
    assert.notEqual(r.status, 0, missing);
    assert.match(r.stderr, new RegExp(missing));
    assert.equal(r.calls, "", `${missing}: AWS 호출이 있었다`);
  }
});

// RPL-447 D3(Main 판단): OAUTH_CLIENT_ID는 G3 형식 ^[A-Za-z0-9_-]{1,64}$ 와 같아야 한다. 아니면 AWS를 부르기 전에 중단한다.
test("ON: OAUTH_CLIENT_ID가 G3 형식(영문·숫자·_·-, 1~64자)이 아니면 AWS 호출 없이 중단한다", () => {
  for (const bad of ["bad.client", "bad:client", "a".repeat(65), "has space"]) {
    const ctx = setup();
    const r = run(ctx, ["deploy", "--account", ACCOUNT], { extraEnv: { OAUTH_CLIENT_ID: bad } });
    assert.notEqual(r.status, 0, bad);
    assert.equal(r.calls, "", `${bad}: AWS 호출이 있었다`);
  }
});

test("ON: OAUTH_CONSENT_TABLE을 빼면 기본 dev-platform-oauth-state로 배포한다(Consent B)", () => {
  const ctx = setup();
  const r = run(ctx, ["deploy", "--account", ACCOUNT], { omitEnv: ["OAUTH_CONSENT_TABLE"] });
  assert.equal(r.status, 0, r.stderr);
  const env = JSON.parse(fs.readFileSync(path.join(ctx.state, "last-env.json"), "utf8"));
  assert.equal(env.Variables.OAUTH_CONSENT_TABLE, "dev-platform-oauth-state");
  assert.deepEqual(Object.keys(env.Variables).sort(), [...REQUIRED_ENV].sort());
});

test("ON: OAUTH_RESOURCE_ID가 https가 아니면 AWS 호출 없이 중단한다", () => {
  const ctx = setup();
  const r = run(ctx, ["deploy", "--account", ACCOUNT], { extraEnv: { OAUTH_RESOURCE_ID: "http://mcp.example.invalid/mcp" } });
  assert.notEqual(r.status, 0);
  assert.equal(r.calls, "");
});

test("ON: 환경변수 값은 stdout·stderr·호출 인자에 나오지 않고, 함수 환경 파일에는 조립이 읽는 이름 11개만 있다", () => {
  const ctx = setup();
  const r = run(ctx, ["deploy", "--account", ACCOUNT]);
  assert.equal(r.status, 0, r.stderr);
  for (const v of [TABLE_TOKEN, TABLE_ACCOUNT, TABLE_CONSENT, RESOURCE_ID, CLIENT_ID, JWK_PARAM, COOKIE_PARAM]) {
    assert.equal(r.stdout.includes(v), false, "stdout에 값이 있다");
    assert.equal(r.stderr.includes(v), false, "stderr에 값이 있다");
    assert.equal(r.calls.includes(v), false, "호출 인자에 값이 있다");
  }
  const env = JSON.parse(fs.readFileSync(path.join(ctx.state, "last-env.json"), "utf8"));
  assert.deepEqual(Object.keys(env.Variables).sort(), [...REQUIRED_ENV].sort());
  assert.equal(env.Variables.OAUTH_RESOURCE_ID, RESOURCE_ID);
  assert.equal(env.Variables.OAUTH_ISSUER, ISSUER_DEFAULT); // 기본 발급자
  assert.equal(env.Variables.OAUTH_PROVIDER_JWK_PARAM, JWK_PARAM); // Parameter 이름만, 비밀값 아님
});

test("ON: OAUTH_ORIGIN과 OAUTH_DISCONNECT_RETURN_URL을 함께 주면 13개가 들어가고, 하나만 주면 AWS 호출 없이 중단한다", () => {
  const ctx = setup();
  const r = run(ctx, ["deploy", "--account", ACCOUNT], { extraEnv: { OAUTH_ORIGIN: ORIGIN, OAUTH_DISCONNECT_RETURN_URL: RETURN_URL } });
  assert.equal(r.status, 0, r.stderr);
  const env = JSON.parse(fs.readFileSync(path.join(ctx.state, "last-env.json"), "utf8"));
  assert.deepEqual(Object.keys(env.Variables).sort(), [...REQUIRED_ENV, "OAUTH_ORIGIN", "OAUTH_DISCONNECT_RETURN_URL"].sort());
  assert.equal(r.stdout.includes(ORIGIN) || r.stderr.includes(RETURN_URL), false);
  const ctx2 = setup();
  const r2 = run(ctx2, ["deploy", "--account", ACCOUNT], { extraEnv: { OAUTH_ORIGIN: ORIGIN } });
  assert.notEqual(r2.status, 0);
  assert.equal(r2.calls, "");
});

// RPL-605: ChatGPT 클라이언트 식별자는 배포 때마다 함수 환경을 통째로 쓰므로 스크립트가 받아야 다음 배포에 지워지지 않는다.
const CHATGPT_ID = "test-chatgpt-client";
test("ON: OAUTH_CHATGPT_CLIENT_ID를 주면 함수 환경에 넣고, 값은 stdout·stderr·호출 인자에 나오지 않는다", () => {
  const ctx = setup();
  const r = run(ctx, ["deploy", "--account", ACCOUNT], { extraEnv: { OAUTH_CHATGPT_CLIENT_ID: CHATGPT_ID } });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.includes(CHATGPT_ID) || r.stderr.includes(CHATGPT_ID) || r.calls.includes(CHATGPT_ID), false);
  const env = JSON.parse(fs.readFileSync(path.join(ctx.state, "last-env.json"), "utf8"));
  assert.deepEqual(Object.keys(env.Variables).sort(), [...REQUIRED_ENV, "OAUTH_CHATGPT_CLIENT_ID"].sort());
  assert.equal(env.Variables.OAUTH_CHATGPT_CLIENT_ID, CHATGPT_ID);
});

test("ON: OAUTH_CHATGPT_CLIENT_ID를 주지 않으면 함수 환경에 넣지 않는다 (ChatGPT 꺼짐 상태 유지)", () => {
  const ctx = setup();
  const r = run(ctx, ["deploy", "--account", ACCOUNT]);
  assert.equal(r.status, 0, r.stderr);
  const env = JSON.parse(fs.readFileSync(path.join(ctx.state, "last-env.json"), "utf8"));
  assert.equal("OAUTH_CHATGPT_CLIENT_ID" in env.Variables, false);
});

test("ON: OAUTH_CHATGPT_CLIENT_ID가 형식 오류이거나 OAUTH_CLIENT_ID와 같으면 AWS 호출 없이 중단한다", () => {
  for (const bad of ["bad.chatgpt", "has space", "a".repeat(65), CLIENT_ID]) {
    const ctx = setup();
    const r = run(ctx, ["deploy", "--account", ACCOUNT], { extraEnv: { OAUTH_CHATGPT_CLIENT_ID: bad } });
    assert.notEqual(r.status, 0, bad);
    assert.equal(r.calls, "", `${bad}: AWS 호출이 있었다`);
  }
});

// RPL-447: 연결 해제 설정. 배포는 함수 환경을 통째로 쓰므로, 입력이 없으면 함수에 있던 값을 유지하고 바꾸는 것은 명시 입력으로만 한다.
const ALLOW_KEY = "OAUTH_DISCONNECT_ALLOWED_ACCOUNT_HASHES";
const ALLOW_A = "a1".repeat(32); // 시험용 가짜 해시
const ALLOW_B = "b2".repeat(32);
const DISC_ON = { OAUTH_DISCONNECT_ENABLED: "true", OAUTH_ORIGIN: ORIGIN, OAUTH_DISCONNECT_RETURN_URL: RETURN_URL, [ALLOW_KEY]: ALLOW_A };
const DISC_KEYS = Object.keys(DISC_ON);
const ACTIVATION = "backlink-pass-owner-approved"; // 꺼짐→켜짐 사람 확인 표시(스크립트 상수와 같은 값)
const NEW_ORIGIN = "https://oauth-new.example.invalid";
const NEW_RETURN_URL = "https://app-new.example.invalid/settings";

// current: 함수에 이미 있는 환경값. null이면 함수가 없다.
function runDisconnect(current, extraEnv = {}, { envError } = {}) {
  const ctx = setup();
  for (const [k, v] of Object.entries(current ?? {})) fs.writeFileSync(path.join(ctx.state, `cur-${k}`), v);
  if (envError) fs.writeFileSync(path.join(ctx.state, "env-error"), envError);
  const r = run(ctx, ["deploy", "--account", ACCOUNT], { fnExists: current === null ? 0 : 1, extraEnv });
  const file = path.join(ctx.state, "last-env.json");
  const vars = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")).Variables : null;
  const disc = vars && Object.fromEntries(DISC_KEYS.filter((k) => k in vars).map((k) => [k, vars[k]]));
  for (const v of [ORIGIN, RETURN_URL, NEW_ORIGIN, NEW_RETURN_URL, ALLOW_A, ALLOW_B, ACCOUNT]) {
    assert.equal(r.stdout.includes(v) || r.stderr.includes(v), false, "값이 출력됐다");
  }
  for (const v of [ORIGIN, RETURN_URL, NEW_ORIGIN, NEW_RETURN_URL, ALLOW_A, ALLOW_B]) assert.equal(r.calls.includes(v), false, "호출 인자에 값이 있다");
  return { ...r, disc };
}

function assertRefused(r, pattern, label) {
  assert.notEqual(r.status, 0, label);
  assert.match(r.stderr, pattern, label);
  assert.doesNotMatch(r.calls, writeCalls, label);
}

test("연결 해제: 켜져 있는 함수를 설정 없이 다시 배포해도 네 값이 그대로 남는다", () => {
  const r = runDisconnect(DISC_ON);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.disc, DISC_ON);
  assert.match(r.stderr, /연결 해제 스위치: 켜짐 → 켜짐 \(기존 값 유지\)/);
});

test("연결 해제: 새 함수나 꺼진 함수는 입력이 없으면 꺼진 채로 둔다", () => {
  for (const current of [null, {}, { OAUTH_DISCONNECT_ENABLED: "false" }]) {
    const r = runDisconnect(current);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(r.disc, {});
  }
});

test("연결 해제: 스위치 없이 주소 두 개만 있던 함수는 주소를 유지하고 켜지 않는다", () => {
  const { OAUTH_DISCONNECT_ENABLED: _on, ...urls } = DISC_ON;
  const r = runDisconnect(urls);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.disc, urls);
});

test("연결 해제: true와 주소 두 개를 명시하면 켜지고, 바뀌는 내용이 첫 쓰기 전에 드러난다", () => {
  for (const current of [null, {}]) {
    const r = runDisconnect(current, { ...DISC_ON, OAUTH_DISCONNECT_ACTIVATION_CONFIRM: ACTIVATION });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(r.disc, DISC_ON);
    assert.match(r.stderr, /연결 해제 스위치: 꺼짐 → 켜짐 \(명시 입력\)/);
    assert.ok(r.stderr.indexOf("연결 해제 스위치:") < r.stderr.indexOf("패키지 생성 완료"));
  }
});

test("연결 해제: 끄기는 false를 명시했을 때만 되고, 주소 두 개는 남는다", () => {
  const r = runDisconnect(DISC_ON, { OAUTH_DISCONNECT_ENABLED: "false" });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.disc, { OAUTH_ORIGIN: ORIGIN, OAUTH_DISCONNECT_RETURN_URL: RETURN_URL, [ALLOW_KEY]: ALLOW_A });
  assert.match(r.stderr, /연결 해제 스위치: 켜짐 → 꺼짐 \(명시 입력\)/);
});

test("연결 해제: 주소만 새로 주면 스위치는 유지하고 주소가 바뀐다고 알린다", () => {
  const r = runDisconnect(DISC_ON, { OAUTH_ORIGIN: NEW_ORIGIN, OAUTH_DISCONNECT_RETURN_URL: NEW_RETURN_URL });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.disc, { OAUTH_DISCONNECT_ENABLED: "true", OAUTH_ORIGIN: NEW_ORIGIN, OAUTH_DISCONNECT_RETURN_URL: NEW_RETURN_URL, [ALLOW_KEY]: ALLOW_A });
  assert.match(r.stderr, /OAUTH_ORIGIN: 바뀜/);
  assert.match(r.stderr, /OAUTH_DISCONNECT_RETURN_URL: 바뀜/);
});

test("연결 해제: true인데 주소가 빠졌거나 스위치가 true·false가 아니면 AWS 호출 없이 중단한다", () => {
  const bad = [
    { OAUTH_DISCONNECT_ENABLED: "true" },
    { OAUTH_DISCONNECT_ENABLED: "true", OAUTH_ORIGIN: ORIGIN },
    { OAUTH_DISCONNECT_ENABLED: "true", OAUTH_DISCONNECT_RETURN_URL: RETURN_URL },
    { OAUTH_DISCONNECT_ENABLED: "true", OAUTH_ORIGIN: ORIGIN, OAUTH_DISCONNECT_RETURN_URL: RETURN_URL }, // 허용 계정 없음
    ...["TRUE", "1", "yes", "on", " true", "False"].map((v) => ({ ...DISC_ON, OAUTH_DISCONNECT_ENABLED: v })),
  ];
  for (const extra of bad) {
    const r = runDisconnect(DISC_ON, extra);
    assertRefused(r, /OAUTH_DISCONNECT_ENABLED/, JSON.stringify(extra));
    assert.equal(r.calls, "", "AWS 호출이 있었다");
  }
});

test("연결 해제: 켜진 함수의 주소가 일부만 있거나 읽을 수 없으면 지우지 않고 쓰기 전에 중단한다", () => {
  const cases = [
    { OAUTH_DISCONNECT_ENABLED: "true" },
    { OAUTH_DISCONNECT_ENABLED: "true", OAUTH_ORIGIN: ORIGIN },
    { ...DISC_ON, OAUTH_DISCONNECT_ENABLED: "TRUE" },
    { ...DISC_ON, OAUTH_ORIGIN: `${ORIGIN}/path` },
  ];
  for (const current of cases) assertRefused(runDisconnect(current), /연결 해제/, JSON.stringify(current));
  // 환경변수 복호화 실패는 "값 없음"처럼 보인다. 없음으로 오해하면 켜진 설정이 지워진다.
  assertRefused(runDisconnect({}, {}, { envError: "AccessDeniedException" }), /환경변수를 읽지 못했습니다/);
});

test("연결 해제: 서버가 거부하는 주소는 서버와 같은 검사로 쓰기 전에 중단한다", () => {
  // 둘 다 모양 검사는 통과하지만 서버(readOAuthEnv)는 거부한다. 기본 포트를 적은 origin은 배포되면 모든 요청이 403이다.
  for (const extra of [{ OAUTH_ORIGIN: `${ORIGIN}:443` }, { OAUTH_DISCONNECT_RETURN_URL: "https:///" }]) {
    assertRefused(runDisconnect({}, { ...DISC_ON, ...extra, OAUTH_DISCONNECT_ACTIVATION_CONFIRM: ACTIVATION }), /서버 설정 검사/, JSON.stringify(extra));
  }
});

test("ON: 배포 뒤 Description의 src가 이번 HEAD와 다르면 실패한다 (SHA 확인)", () => {
  const ctx = setup();
  // 함수가 설명을 저장하지 않는 상황(FAKE_DESC_STICKY=1)을 만든다. 확인 단계가 다른 값을 잡아야 한다.
  const r = run(ctx, ["deploy", "--account", ACCOUNT], { fnExists: 1, extraEnv: { FAKE_DESC_STICKY: "1", FAKE_DESC: "src=0000000000000000000000000000000000000000" } });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /배포 SHA 확인 실패/);
});

test("ON: 배포 뒤 Description이 이번 HEAD와 같으면 통과한다", () => {
  const ctx = setup();
  const r = run(ctx, ["deploy", "--account", ACCOUNT]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /배포 SHA 확인 통과/);
});

test("ON: deploy 외 명령은 중단한다", () => {
  const ctx = setup();
  const r = run(ctx, ["status", "--account", ACCOUNT]);
  assert.notEqual(r.status, 0);
  assert.equal(r.calls, "");
});

test("-h는 AWS를 부르지 않고 0으로 끝난다", () => {
  const ctx = setup();
  const r = spawnSync("bash", [SCRIPT, "-h"], { env: { PATH: process.env.PATH, HOME: ctx.dir }, encoding: "utf8" });
  assert.equal(r.status, 0);
  assert.match(r.stdout, /OAUTH_TOKEN_TABLE/);
});

test("MCP 배포 스크립트의 핸들러와 OAuth 패키지 입력은 바뀌지 않았고, OAuth 입력은 MCP 입력의 부분집합이다", () => {
  const mcp = fs.readFileSync(MCP_SCRIPT, "utf8");
  assert.match(mcp, /HANDLER="server\/src\/lambda\.handler"/);
  assert.doesNotMatch(mcp, /oauth-lambda/);
  const sibling = fs.readFileSync(SCRIPT, "utf8");
  const pathsOf = (text) => {
    const m = /PACKAGE_PATHS=\(([\s\S]*?)\)/.exec(text);
    assert.ok(m, "PACKAGE_PATHS 배열이 없다");
    return m[1].replace(/\\\n/g, " ").split(/\s+/).filter(Boolean);
  };
  const mcpPaths = pathsOf(mcp);
  const oauthPaths = pathsOf(sibling);
  assert.ok(oauthPaths.length > 0);
  // MCP 쪽은 디렉터리 항목(server/src)으로 덮을 수 있다. 같은 경로이거나 디렉터리 항목 아래면 포함으로 본다.
  const coveredByMcp = (p) => mcpPaths.some((q) => p === q || p.startsWith(`${q}/`));
  for (const p of oauthPaths) assert.ok(coveredByMcp(p), `${p} 가 MCP 패키지 입력에 없다`);
  assert.ok(sibling.includes(`HANDLER="${HANDLER}"`));
});

test("OAuth 핸들러 진입점: handler export가 있고, 서비스 연결 전에는 503 OAuthUnavailable로 닫는다", async () => {
  const mod = await import(pathToFileURL(ENTRY).href);
  assert.equal(typeof mod.handler, "function");
  const r = await mod.handler({ rawPath: "/authorize", requestContext: { http: { method: "GET" } }, headers: {} });
  assert.equal(r.statusCode, 503);
  assert.match(r.body, /OAuthUnavailable/);
  assert.equal(r.url, undefined);
});

// 가짜 node. 점검 프로세스(…smoke.mjs 호출)일 때만 자기 환경을 기록하고, 필요하면 패키지에서 request-guard를 빼서
// "빠진 파일이 있는 패키지"를 흉내 낸 뒤 진짜 node로 넘긴다. 경로는 생성 시 박아 넣는다(env -i에서도 동작하도록).
function fakeNode(ctx, { dropRequestGuard = false } = {}) {
  const envFile = path.join(ctx.state, "smoke-env.txt");
  const lines = [
    "#!/usr/bin/env bash",
    'case "$1" in',
    "  *smoke.mjs)",
    `    env > ${JSON.stringify(envFile)}`,
  ];
  if (dropRequestGuard) lines.push("    rm -f server/src/request-guard.mjs");
  lines.push("    ;;", "esac", `exec ${JSON.stringify(process.execPath)} "$@"`, "");
  fs.writeFileSync(path.join(ctx.bin, "node"), lines.join("\n"), { mode: 0o755 });
  return envFile;
}

test("배포 전 점검은 격리 환경에서 돈다: 부모 환경의 OAUTH_*·AWS_* 값이 점검 프로세스에 넘어가지 않고 점검은 503으로 통과한다", () => {
  const ctx = setup();
  const envFile = fakeNode(ctx);
  const r = run(ctx, ["deploy", "--account", ACCOUNT], {
    extraEnv: { AWS_ACCESS_KEY_ID: "test-fake-access-key", AWS_PROFILE: "test-fake-profile" },
  });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /실행 점검 통과 \(기본 응답 503\)/);
  const leaked = fs.readFileSync(envFile, "utf8").split("\n").filter((l) => /^(OAUTH_|AWS_)/.test(l));
  assert.deepEqual(leaked, [], "점검 프로세스에 OAUTH_·AWS_ 환경변수가 넘어갔다(값은 출력하지 않음)");
});

test("패키지에 request-guard가 빠진 채 점검하면 배포를 막고, 쓰기 호출(함수·코드·로그)은 한 번도 나가지 않는다", () => {
  const ctx = setup();
  fakeNode(ctx, { dropRequestGuard: true });
  const r = run(ctx, ["deploy", "--account", ACCOUNT]);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /OAuth 핸들러 실행 점검 실패/);
  assert.doesNotMatch(r.calls, writeCalls);
});

// RPL-447 2차: 배포는 함수 환경을 통째로 쓰므로, 입력이 없는 ChatGPT 클라이언트 ID와 재동의 주소도 함수에 있던 값을 이어받는다.
const CHATGPT_OLD = "test-chatgpt-old";
const RECONSENT_URL = "https://app.example.invalid/reconsent";
const NEW_RECONSENT_URL = "https://app-new.example.invalid/reconsent";

// 함수 환경(current)을 넣고 배포한 뒤 최종 환경 파일을 돌려준다. 긴 값(주소·ID)은 출력과 호출 인자에 나오면 안 된다.
// 문서 권한을 켠 시험에는 형식이 맞는 허용 계정 목록을 기본으로 넣는다(RPL-633). 목록이 없을 때의 거부는 아래 전용 시험이 본다. 가짜 해시다.
const HUB_LIST = ["c".repeat(64), "d".repeat(64)].join(",");
const withHubList = (o) => (o.OAUTH_DOCUMENT_SCOPES === "on" && !("OHMYAI_DOCUMENT_HUB_ACCOUNT_HASHES" in o) ? { ...o, OHMYAI_DOCUMENT_HUB_ACCOUNT_HASHES: HUB_LIST } : o);
function runWithFunction(current, extraEnv = {}) {
  current = current === null ? null : withHubList(current ?? {});
  extraEnv = withHubList(extraEnv);
  const ctx = setup();
  for (const [k, v] of Object.entries(current ?? {})) fs.writeFileSync(path.join(ctx.state, `cur-${k}`), v);
  const r = run(ctx, ["deploy", "--account", ACCOUNT], { fnExists: current === null ? 0 : 1, extraEnv });
  const file = path.join(ctx.state, "last-env.json");
  const vars = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")).Variables : null;
  for (const v of [...Object.values(current ?? {}), ...Object.values(extraEnv)].filter((x) => x.length > 8)) {
    assert.equal(r.stdout.includes(v) || r.stderr.includes(v), false, "값이 출력됐다");
    assert.equal(r.calls.includes(v), false, "호출 인자에 값이 있다");
  }
  return { ...r, vars };
}

test("ChatGPT 클라이언트 ID: 입력이 없으면 함수에 있던 값을 유지하고, 값 없이 유지라고만 알린다", () => {
  const r = runWithFunction({ OAUTH_CHATGPT_CLIENT_ID: CHATGPT_OLD });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.vars.OAUTH_CHATGPT_CLIENT_ID, CHATGPT_OLD);
  assert.match(r.stderr, /OAUTH_CHATGPT_CLIENT_ID: 유지/);
});

test("ChatGPT 클라이언트 ID: 새 값을 주면 바꾸고, 값 없이 바뀜이라고만 알린다", () => {
  const r = runWithFunction({ OAUTH_CHATGPT_CLIENT_ID: CHATGPT_OLD }, { OAUTH_CHATGPT_CLIENT_ID: CHATGPT_ID });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.vars.OAUTH_CHATGPT_CLIENT_ID, CHATGPT_ID);
  assert.match(r.stderr, /OAUTH_CHATGPT_CLIENT_ID: 바뀜/);
});

test("ChatGPT 클라이언트 ID: 함수에 있던 값이 형식에 어긋나거나 OAUTH_CLIENT_ID와 같으면 쓰기 전에 거부한다", () => {
  for (const bad of ["bad.chatgpt", "a".repeat(65), CLIENT_ID]) {
    assertRefused(runWithFunction({ OAUTH_CHATGPT_CLIENT_ID: bad }), /OAUTH_CHATGPT_CLIENT_ID/, bad);
  }
});

test("재동의 주소: 입력이 없으면 함수에 있던 값을 유지하고, 새 값을 주면 바꾸고 알린다", () => {
  let r = runWithFunction({ OAUTH_RECONSENT_URL: RECONSENT_URL });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.vars.OAUTH_RECONSENT_URL, RECONSENT_URL);
  assert.match(r.stderr, /OAUTH_RECONSENT_URL: 유지/);
  r = runWithFunction({ OAUTH_RECONSENT_URL: RECONSENT_URL }, { OAUTH_RECONSENT_URL: NEW_RECONSENT_URL });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.vars.OAUTH_RECONSENT_URL, NEW_RECONSENT_URL);
  assert.match(r.stderr, /OAUTH_RECONSENT_URL: 바뀜/);
});

test("재동의 주소: 입력이나 함수 값이 https 형식이 아니거나 서버 검사(readOAuthEnv)에 어긋나면 쓰기 전에 거부한다", () => {
  const bad = ["http://app.example.invalid/reconsent", "https://user:pw@app.example.invalid/x", "https:///"];
  for (const v of bad) {
    assertRefused(runWithFunction({}, { OAUTH_RECONSENT_URL: v }), /OAUTH_RECONSENT_URL/, `입력 ${v}`);
    assertRefused(runWithFunction({ OAUTH_RECONSENT_URL: v }), /OAUTH_RECONSENT_URL|서버 설정 검사/, `함수 ${v}`);
  }
});

test("함수에 있는 서버 설정 이름이 재배포 뒤에도 모두 남는다 (연결 해제·ChatGPT·재동의)", () => {
  const current = {
    OAUTH_DISCONNECT_ENABLED: "true",
    OAUTH_ORIGIN: ORIGIN,
    OAUTH_DISCONNECT_RETURN_URL: RETURN_URL,
    [ALLOW_KEY]: ALLOW_A,
    OAUTH_CHATGPT_CLIENT_ID: CHATGPT_OLD,
    OAUTH_RECONSENT_URL: RECONSENT_URL,
  };
  const r = runWithFunction(current);
  assert.equal(r.status, 0, r.stderr);
  for (const [k, v] of Object.entries(current)) assert.equal(r.vars[k], v, k);
  assert.deepEqual(Object.keys(r.vars).sort(), [...REQUIRED_ENV, ...Object.keys(current)].sort());
});

test("연결 해제 스위치가 false인 함수는 false를 넣지 않아도 남는 이름이 없다 (꺼짐과 같다)", () => {
  const r = runWithFunction({ OAUTH_DISCONNECT_ENABLED: "false" });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(Object.keys(r.vars).sort(), [...REQUIRED_ENV].sort());
});

test("예약 폐기 재처리 스위치: 기본 꺼짐, 켜짐은 다음 배포에도 유지, false로만 끄고, 다른 값은 AWS 호출 없이 거부한다", () => {
  const KEY = "OAUTH_REVOKE_RETRY_ENABLED";
  for (const [current, input, expected] of [
    [null, {}, undefined], [{}, {}, undefined], [{ [KEY]: "false" }, {}, undefined], [{ [KEY]: "TRUE" }, {}, undefined],
    [{}, { [KEY]: "true" }, "true"], [{ [KEY]: "true" }, {}, "true"], [{ [KEY]: "true" }, { [KEY]: "false" }, undefined],
  ]) {
    const r = runWithFunction(current, input);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.vars[KEY], expected, JSON.stringify([current, input]));
    assert.match(r.stderr, expected === "true" ? /예약 폐기 재처리: 켜짐/ : /예약 폐기 재처리: 꺼짐/);
  }
  const bad = runWithFunction({}, { [KEY]: "on" });
  assert.notEqual(bad.status, 0);
  assert.equal(/CALL /.test(bad.calls), false);
});

// 개인정보 안내 시행일 (RPL-633 후속): 문서 권한을 꺼짐→켜짐이나 새 함수 켜기로 바꿀 때만 필요하다. 이미 켜진 재배포·끄기는 필요 없다.
const N = "OAUTH_DOCUMENT_NOTICE_DATE";
const NOTICE_OK = "2000-01-01";
const todayUtc = () => new Date().toISOString().slice(0, 10);
test("문서 권한 켜기: 꺼짐→켜짐과 새 함수 켜기는 OAUTH_DOCUMENT_NOTICE_DATE가 필요하고, 틀린 날짜는 AWS를 바꾸기 전에 막는다 (RPL-633 후속)", () => {
  const [S, T] = ["OAUTH_DOCUMENT_SCOPES", "OAUTH_DOCUMENT_SCOPES_SINCE"];
  const at = (offset) => String(Math.floor(Date.now() / 1000) + offset);
  const [old, near, recent] = [at(-9000), at(-300), at(-60)];
  const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
  // 확인 기록 없이 켜거나, 틀린 날짜로 켜면 막힌다.
  for (const [current, input] of [
    [{}, { [S]: "on", [T]: recent }],
    [{ [S]: "off", [T]: old }, { [S]: "on", [T]: near }],
    [{ [S]: "off", [T]: old }, { [S]: "on", [T]: near, [N]: "" }],
    [{ [S]: "off", [T]: old }, { [S]: "on", [T]: near, [N]: "2026-02-30" }],
    [{ [S]: "off", [T]: old }, { [S]: "on", [T]: near, [N]: "2026-1-1" }],
    [{ [S]: "off", [T]: old }, { [S]: "on", [T]: near, [N]: tomorrow }],
    [{ [S]: "off", [T]: old }, { [S]: "on", [T]: near, [N]: "secret-value" }],
  ]) {
    const r = runWithFunction(current, input);
    assert.notEqual(r.status, 0, JSON.stringify([current, input]));
    assert.match(r.stderr, /OAUTH_DOCUMENT_NOTICE_DATE/, JSON.stringify([current, input]));
    assert.doesNotMatch(r.calls, writeCalls, JSON.stringify([current, input]));
    assert.equal(r.stderr.includes("secret-value"), false);
  }
  // 형식과 날짜가 맞으면 켜고, 확인 날짜 값은 함수 환경에 넣지 않는다.
  for (const [current, input] of [
    [{}, { [S]: "on", [T]: recent, [N]: NOTICE_OK }],
    [{ [S]: "off", [T]: old }, { [S]: "on", [T]: near, [N]: todayUtc() }],
  ]) {
    const r = runWithFunction(current, input);
    assert.equal(r.status, 0, `${JSON.stringify([current, input])} ${r.stderr}`);
    assert.equal(r.vars[N], undefined);
    assert.equal(r.vars[S], "on");
  }
  // 이미 켜진 재배포와 끄기는 확인 날짜 없이 된다.
  for (const [current, input] of [
    [{ [S]: "on", [T]: old }, {}],
    [{ [S]: "on", [T]: old }, { [S]: "off" }],
  ]) {
    const r = runWithFunction(current, input);
    assert.equal(r.status, 0, `${JSON.stringify([current, input])} ${r.stderr}`);
  }
});

test("문서 권한 스위치와 기준 시각: 입력이 없으면 유지하고, 켤 때는 기준 시각을 새로 받고, off로만 끈다 (RPL-633)", () => {
  const [S, T] = ["OAUTH_DOCUMENT_SCOPES", "OAUTH_DOCUMENT_SCOPES_SINCE"];
  const at = (offset) => String(Math.floor(Date.now() / 1000) + offset);
  const [old, mid, near, recent] = [at(-9000), at(-3000), at(-300), at(-60)]; // 꺼짐→켜짐은 최근 10분 안의 시각만 받는다
  for (const [current, input, expected] of [
    [null, {}, []], [{}, {}, []], [{ [S]: "ON", [T]: old }, {}, []], [{ [T]: old }, {}, []],
    [{}, { [S]: "on", [T]: recent, [N]: NOTICE_OK }, ["on", recent]],
    [{ [S]: "on", [T]: old }, {}, ["on", old]],
    [{ [S]: "on", [T]: old }, { [S]: "on" }, ["on", old]],
    [{ [S]: "on", [T]: old }, { [T]: recent }, ["on", recent]],
    [{ [S]: "on", [T]: old }, { [S]: "on", [T]: mid }, ["on", mid]],
    [{ [S]: "off", [T]: old }, { [S]: "on", [T]: near, [N]: todayUtc() }, ["on", near]],
    [{ [S]: "on", [T]: old }, { [S]: "off" }, []],
    [{ [S]: "on", [T]: "broken" }, { [S]: "off" }, []],
  ]) {
    const r = runWithFunction(current, input);
    assert.equal(r.status, 0, `${JSON.stringify([current, input])} ${r.stderr}`);
    assert.deepEqual([r.vars[S], r.vars[T]].filter((v) => v !== undefined), expected, JSON.stringify([current, input]));
    assert.match(r.stderr, expected.length ? /문서 권한: 켜짐/ : /문서 권한: 꺼짐/);
  }
  for (const [current, input] of [
    [{}, { [S]: "true" }], [{}, { [S]: "on" }], [{ [T]: old }, { [S]: "on" }], [{}, { [T]: recent }], [{}, { [S]: "off", [T]: recent }],
    [{}, { [S]: "on", [T]: old }], [null, { [S]: "on", [T]: at(-660) }], [{ [S]: "off", [T]: old }, { [S]: "on", [T]: old }],
    ...["today", `${recent}000`, `0${recent}`, at(3600)].map((bad) => [{}, { [S]: "on", [T]: bad }]),
    [{ [S]: "on", [T]: recent }, { [T]: old }], [{ [S]: "on", [T]: "broken" }, {}], [{ [S]: "on" }, {}],
  ]) assertRefused(runWithFunction(current, input), /OAUTH_DOCUMENT_SCOPES/, JSON.stringify([current, input]));
});

// 재발 방지 대조: 서버가 읽는 이름(assemble.mjs·env-core.mjs·scheduled-event.mjs·document-scopes.mjs의 따옴표 이름 전부)과 스크립트의 목록·환경 파일 쓰기가 같아야 한다.
test("서버가 읽는 OAuth 환경변수 이름 전부가 배포 스크립트의 목록과 환경 파일 쓰기에 있다", () => {
  const assembleSrc = ["assemble.mjs", "env-core.mjs", "scheduled-event.mjs", "document-scopes.mjs"].map((f) => fs.readFileSync(path.join(ROOT, "server", "oauth", f), "utf8")).join("\n");
  const serverNames = [...new Set([...assembleSrc.matchAll(/"(OAUTH_[A-Z_]+)"/g)].map((m) => m[1]))].sort();
  const sh = fs.readFileSync(SCRIPT, "utf8");
  const m = /SERVER_ENV_NAMES=\(([^)]*)\)/.exec(sh);
  assert.ok(m, "SERVER_ENV_NAMES 목록이 스크립트에 없다");
  assert.deepEqual(m[1].trim().split(/\s+/).sort(), serverNames);
  for (const n of serverNames) assert.ok(sh.includes(`"${n}":`), `${n}: 환경 파일에 쓰지 않는다`);
});

// 2차 보강(독립 검수 M-1·MINOR 1·3·5). 켜기는 사람 확인을 요구하고, 끄기는 깨진 주소가 있어도 열려 있다.
const ACT_KEY = "OAUTH_DISCONNECT_ACTIVATION_CONFIRM";
const ACTIVATION_ALL = "all-accounts-p1-p4-closed-owner-approved"; // 전체 계정(all) 전용 확인 표시
const phraseFor = (allow) => (allow === "all" ? ACTIVATION_ALL : ACTIVATION);

test("연결 해제 켜기(꺼짐·새 함수→켜짐): 확인 표시가 없거나 다르면 AWS 쓰기 전에 거부한다", () => {
  for (const current of [null, {}, { OAUTH_DISCONNECT_ENABLED: "false" }]) {
    assertRefused(runDisconnect(current, DISC_ON), new RegExp(ACT_KEY), `없음 ${JSON.stringify(current)}`);
  }
  assertRefused(runDisconnect(null, { ...DISC_ON, [ACT_KEY]: "yes" }), new RegExp(ACT_KEY), "다른 값");
});

test("연결 해제 켜기: 확인 표시를 주면 켜지고, 표시는 함수 환경에 저장되지 않는다", () => {
  const r = runWithFunction(null, { ...DISC_ON, [ACT_KEY]: ACTIVATION });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(ACT_KEY in r.vars, false, "확인 표시가 함수 환경에 저장됐다");
  assert.equal(r.vars.OAUTH_DISCONNECT_ENABLED, "true");
});

test("연결 해제: 이미 켜진 함수는 확인 표시 없이 같은 명시 입력으로 재배포된다", () => {
  const r = runDisconnect(DISC_ON, DISC_ON);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.disc, DISC_ON);
  assert.doesNotMatch(r.stderr, new RegExp(ACT_KEY));
});

test("연결 해제 끄기: 주소가 없거나 깨졌거나 한쪽만 있어도 false만으로 끌 수 있고, 깨진 주소는 넣지 않는다", () => {
  const cases = [
    { OAUTH_ORIGIN: ORIGIN },
    { OAUTH_DISCONNECT_RETURN_URL: RETURN_URL },
    { OAUTH_DISCONNECT_ENABLED: "true", OAUTH_ORIGIN: "http://bad.example.invalid", OAUTH_DISCONNECT_RETURN_URL: RETURN_URL },
    { OAUTH_DISCONNECT_ENABLED: "true", OAUTH_ORIGIN: ORIGIN, OAUTH_DISCONNECT_RETURN_URL: "https:///" },
  ];
  for (const current of cases) {
    const r = runWithFunction(current, { OAUTH_DISCONNECT_ENABLED: "false" });
    assert.equal(r.status, 0, `${Object.keys(current).join(",")}: ${r.stderr}`);
    assert.deepEqual(Object.keys(r.vars).sort(), [...REQUIRED_ENV].sort());
  }
});

test("연결 해제 끄기: 주소 두 개가 모양은 맞지만 서버가 거부하면 주소를 뺀 뒤 다시 검사해 끌 수 있다", () => {
  const r = runWithFunction({ OAUTH_DISCONNECT_ENABLED: "true", OAUTH_ORIGIN: ORIGIN, OAUTH_DISCONNECT_RETURN_URL: "https:///" }, { OAUTH_DISCONNECT_ENABLED: "false" });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /서버 검사에서 막혀 넣지 않음/);
  assert.deepEqual(Object.keys(r.vars).sort(), [...REQUIRED_ENV].sort());
});

test("연결 해제 끄기: 유효한 주소 두 개는 끌 때도 그대로 남는다 (기존 동작 유지)", () => {
  const r = runWithFunction(DISC_ON, { OAUTH_DISCONNECT_ENABLED: "false" });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.vars.OAUTH_ORIGIN, ORIGIN);
  assert.equal(r.vars.OAUTH_DISCONNECT_RETURN_URL, RETURN_URL);
  assert.equal("OAUTH_DISCONNECT_ENABLED" in r.vars, false);
});

// RPL-447: 해제를 처리할 계정(해시 목록 또는 all). 누가 해제할 수 있는지가 바뀌는 배포는 사람 확인을 요구한다.
test("허용 계정: 목록 변경과 all 전환은 확인 표시가 있어야 하고, 있으면 바뀜이라고만 알린다", () => {
  for (const next of [`${ALLOW_A},${ALLOW_B}`, ALLOW_B, "all"]) {
    for (const current of [DISC_ON, { ...DISC_ON, OAUTH_DISCONNECT_ENABLED: "false" }, {}]) {
      const label = `${Object.keys(current).length} ${next.length}`;
      assertRefused(runDisconnect(current, { [ALLOW_KEY]: next }), new RegExp(ACT_KEY), label);
      const ok = runDisconnect(current, { [ALLOW_KEY]: next, [ACT_KEY]: phraseFor(next) });
      assert.equal(ok.status, 0, ok.stderr);
      assert.equal(ok.disc[ALLOW_KEY], next);
      assert.equal(ok.disc.OAUTH_DISCONNECT_ENABLED, current.OAUTH_DISCONNECT_ENABLED === "true" ? "true" : undefined, "목록만으로 켜지지 않는다");
      assert.match(ok.stderr, new RegExp(`${ALLOW_KEY}: (바뀜|새로 넣음)`));
    }
  }
});

test("허용 계정: 시험용 확인 문구로는 all이 통과하지 않고, 전체 계정 문구로는 목록이 통과하지 않는다", () => {
  const ALL_ON = { ...DISC_ON, [ALLOW_KEY]: "all" };
  // 켜기, 켜진 채 전환, 꺼진 채 미리 넣기 모두 막는다.
  for (const [current, input] of [[null, ALL_ON], [{}, ALL_ON], [DISC_ON, ALL_ON], [DISC_ON, { [ALLOW_KEY]: "all" }], [{}, { [ALLOW_KEY]: "all" }]]) {
    assertRefused(runDisconnect(current, { ...input, [ACT_KEY]: ACTIVATION }), new RegExp(ACTIVATION_ALL), "all + 시험용 문구");
    assert.equal(runDisconnect(current, { ...input, [ACT_KEY]: ACTIVATION_ALL }).status, 0, "all + 전체 문구");
  }
  // 이미 all이 들어 있는 꺼진 함수를 켜는 경우도 같다.
  assertRefused(runDisconnect({ ...ALL_ON, OAUTH_DISCONNECT_ENABLED: "false" }, { ...ALL_ON, [ACT_KEY]: ACTIVATION }), new RegExp(ACTIVATION_ALL), "all이 있던 함수 켜기");
  assertRefused(runDisconnect({}, { ...DISC_ON, [ACT_KEY]: ACTIVATION_ALL }), new RegExp(ACTIVATION), "목록 + 전체 문구");
});

test("허용 계정: 배포 로그는 범위를 개수로만 알리고 첫 쓰기 전에 나온다", () => {
  for (const [allow, scope] of [[ALLOW_A, "범위: 허용 계정 1개"], [`${ALLOW_A},${ALLOW_B}`, "범위: 허용 계정 2개"], [`${ALLOW_A},${ALLOW_A}`, "범위: 허용 계정 1개"], ["all", "범위: 전체 계정"]]) {
    const r = runDisconnect({ ...DISC_ON, [ALLOW_KEY]: allow }); // 이어받기. 해시 미출력은 runDisconnect가 확인한다
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(r.stderr.split("\n").filter((l) => l.startsWith("범위:")), [scope]);
    assert.ok(r.stderr.indexOf(scope) < r.stderr.indexOf("패키지 생성 완료"));
  }
});

test("허용 계정: 형식이 틀리거나 all과 섞인 입력은 AWS 호출 없이, 값을 출력하지 않고 중단한다", () => {
  const bad = ["acct-raw-value-1", ALLOW_A.toUpperCase(), ALLOW_A.slice(1), `${ALLOW_A},`, `${ALLOW_A}, ${ALLOW_B}`, `all,${ALLOW_A}`, `${ALLOW_A},all`, "ALL", " all", `${ALLOW_A}\n`];
  for (const v of bad) {
    const r = runDisconnect(DISC_ON, { ...DISC_ON, [ALLOW_KEY]: v, [ACT_KEY]: ACTIVATION });
    assertRefused(r, new RegExp(ALLOW_KEY), JSON.stringify(v));
    assert.equal(r.calls, "", "AWS 호출이 있었다");
    if (v.length > 4) assert.equal(r.stderr.includes(v), false, "값이 출력됐다");
  }
});

test("허용 계정: 켜진 함수에 값이 없거나 깨졌으면 입력 없는 재배포를 중단하고, false로는 끌 수 있다", () => {
  const { [ALLOW_KEY]: _allow, ...noAllow } = DISC_ON;
  for (const current of [noAllow, { ...DISC_ON, [ALLOW_KEY]: `all,${ALLOW_A}` }, { ...DISC_ON, [ALLOW_KEY]: 'x","OAUTH_X":"y' }]) {
    assertRefused(runDisconnect(current), new RegExp(ALLOW_KEY), "켜짐 유지");
    const off = runDisconnect(current, { OAUTH_DISCONNECT_ENABLED: "false" });
    assert.equal(off.status, 0, off.stderr);
    assert.deepEqual(off.disc, { OAUTH_ORIGIN: ORIGIN, OAUTH_DISCONNECT_RETURN_URL: RETURN_URL });
  }
  assertRefused(runDisconnect({ [ALLOW_KEY]: "broken-value" }), new RegExp(ALLOW_KEY), "꺼진 함수의 깨진 값, 입력 없음");
});

test("허용 계정: 패키지 준비 중 함수의 값이 바뀌면 쓰기 전에 중단한다", () => {
  const ctx = setup();
  for (const [k, v] of Object.entries(DISC_ON)) fs.writeFileSync(path.join(ctx.state, `cur-${k}`), v);
  fs.writeFileSync(path.join(ctx.bin, "npm"), FAKE_NPM.replace("#!/usr/bin/env bash\n", `#!/usr/bin/env bash\nprintf all > "$FAKE_STATE/cur-${ALLOW_KEY}"\n`), { mode: 0o755 });
  assertRefused(run(ctx, ["deploy", "--account", ACCOUNT], { fnExists: 1 }), /배포 준비 중에 바뀌었습니다/, "바뀐 허용 계정");
});

test("guard_known_names 호출이 배포 본문에 있고 서버 검사보다 먼저 돈다 (호출을 지우면 실패)", () => {
  const m = /cmd_deploy_oauth\(\) \{([\s\S]*?)\n\}/.exec(fs.readFileSync(SCRIPT, "utf8"));
  assert.ok(m, "cmd_deploy_oauth가 없다");
  const lines = m[1].split("\n").map((s) => s.trim());
  const g = lines.indexOf("guard_known_names");
  assert.ok(g >= 0, "guard_known_names 호출이 없다");
  assert.ok(g < lines.indexOf("check_env_with_server"), "guard가 서버 검사 뒤에 있다");
  const rc = lines.indexOf("recheck_inherited");
  assert.ok(rc > lines.indexOf("check_env_with_server"), "쓰기 직전 재확인이 서버 검사 뒤에 있다");
  assert.ok(rc < lines.indexOf("ensure_log_group"), "쓰기 직전 재확인이 로그 그룹 호출·설정 쓰기 앞에 있다");
});

test("쓰기 직전 재확인: 패키지 준비 중 함수의 이어받은 값이 바뀌면 쓰기 전에 중단한다", () => {
  const ctx = setup();
  fs.writeFileSync(path.join(ctx.state, `cur-OAUTH_CHATGPT_CLIENT_ID`), CHATGPT_OLD);
  // 패키지 빌드(npm 호출) 중에 함수 값이 바뀌었다고 흉내 낸다.
  const moved = FAKE_NPM.replace("#!/usr/bin/env bash\n", `#!/usr/bin/env bash\nprintf '%s' test-chatgpt-moved > "$FAKE_STATE/cur-OAUTH_CHATGPT_CLIENT_ID"\n`);
  fs.writeFileSync(path.join(ctx.bin, "npm"), moved, { mode: 0o755 });
  const r = run(ctx, ["deploy", "--account", ACCOUNT], { fnExists: 1 });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /배포 준비 중에 바뀌었습니다/);
  assert.doesNotMatch(r.calls, writeCalls);
  assert.equal(r.stderr.includes("test-chatgpt-moved"), false);
});

// 3차 보강(독립 검수 재검수 지적). 입력한 주소는 빼지 않고, 함수에서 이어받은 깨진 값만 명시 false일 때 뺀다.
test("재현 1: 꺼진 함수의 정상 주소에 새 :443 origin을 입력하면 서버 검사에서 중단하고 아무것도 쓰지 않는다", () => {
  const r = runDisconnect(
    { OAUTH_DISCONNECT_ENABLED: "false", OAUTH_ORIGIN: ORIGIN, OAUTH_DISCONNECT_RETURN_URL: RETURN_URL },
    { OAUTH_DISCONNECT_ENABLED: "false", OAUTH_ORIGIN: `${ORIGIN}:443`, OAUTH_DISCONNECT_RETURN_URL: RETURN_URL },
  );
  assertRefused(r, /서버 설정 검사/, "입력 :443");
  assert.doesNotMatch(r.stderr, /넣지 않음/, "입력한 주소를 말없이 뺐다");
});

test("재현 2: 꺼진 함수의 깨진 origin을 입력 없이 재배포하면 말없이 빼지 않고 해결 방법을 안내하며 중단한다", () => {
  const r = runDisconnect({ OAUTH_DISCONNECT_ENABLED: "false", OAUTH_ORIGIN: "http://bad.example.invalid", OAUTH_DISCONNECT_RETURN_URL: RETURN_URL });
  assertRefused(r, /OAUTH_DISCONNECT_ENABLED=false/, "깨진 함수 값, 입력 없음");
});

test("재현 2의 해결: 같은 깨진 함수를 false로 명시하면 주소를 로그로 알리고 빼서 끈다", () => {
  const r = runWithFunction(
    { OAUTH_DISCONNECT_ENABLED: "false", OAUTH_ORIGIN: "http://bad.example.invalid", OAUTH_DISCONNECT_RETURN_URL: RETURN_URL },
    { OAUTH_DISCONNECT_ENABLED: "false" },
  );
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /연결 해제 주소: 넣지 않음/);
  assert.deepEqual(Object.keys(r.vars).sort(), [...REQUIRED_ENV].sort());
});

test("스위치만 켜져 있고 주소가 없던 함수에 주소를 새로 주면 확인 표시를 요구한다", () => {
  const r = runDisconnect({ OAUTH_DISCONNECT_ENABLED: "true", [ALLOW_KEY]: ALLOW_A }, { OAUTH_ORIGIN: ORIGIN, OAUTH_DISCONNECT_RETURN_URL: RETURN_URL });
  assertRefused(r, /OAUTH_DISCONNECT_ACTIVATION_CONFIRM/, "확인 없음");
  const ok = runDisconnect({ OAUTH_DISCONNECT_ENABLED: "true", [ALLOW_KEY]: ALLOW_A }, { OAUTH_ORIGIN: ORIGIN, OAUTH_DISCONNECT_RETURN_URL: RETURN_URL, [ACT_KEY]: ACTIVATION });
  assert.equal(ok.status, 0, ok.stderr);
});

test("재동의 주소가 깨진 꺼진 함수도 false로 끌 수 있다 (입력한 재동의 주소는 빼지 않는다)", () => {
  for (const recon of ["http://bad.example.invalid/r", "https:///"]) {
    const r = runWithFunction(
      { OAUTH_DISCONNECT_ENABLED: "true", OAUTH_ORIGIN: ORIGIN, OAUTH_DISCONNECT_RETURN_URL: RETURN_URL, OAUTH_RECONSENT_URL: recon },
      { OAUTH_DISCONNECT_ENABLED: "false" },
    );
    assert.equal(r.status, 0, `${recon}: ${r.stderr}`);
    assert.equal("OAUTH_RECONSENT_URL" in r.vars, false, recon);
    assert.equal(r.vars.OAUTH_ORIGIN, ORIGIN, recon);
  }
  const typed = runWithFunction({ OAUTH_DISCONNECT_ENABLED: "false" }, { OAUTH_RECONSENT_URL: "http://bad.example.invalid/r" });
  assert.notEqual(typed.status, 0);
  assert.doesNotMatch(typed.calls, writeCalls);
});

test("ChatGPT 클라이언트 ID가 깨진 함수는 false로도 끌 수 없다 (문서화된 예외, 값을 말없이 빼지 않는다)", () => {
  const r = runWithFunction({ OAUTH_CHATGPT_CLIENT_ID: "bad.chatgpt" }, { OAUTH_DISCONNECT_ENABLED: "false" });
  assertRefused(r, /OAUTH_CHATGPT_CLIENT_ID/, "깨진 ChatGPT ID");
});

// 재발 방지: guard_known_names가 실제로 거부해야 한다. 쓰기 목록에서 ChatGPT 줄을 빼는 변이를 만들어 가드가 잡는지 본다.
function mutantScript(ctx, transform) {
  const repo = path.join(ctx.dir, "repo");
  fs.mkdirSync(path.join(repo, "server", "deploy"), { recursive: true });
  fs.mkdirSync(path.join(repo, "server", "src"), { recursive: true });
  fs.cpSync(path.join(ROOT, "server", "oauth"), path.join(repo, "server", "oauth"), { recursive: true });
  for (const f of ["server/src/request-guard.mjs", "server/package.json", "server/package-lock.json"]) {
    fs.copyFileSync(path.join(ROOT, f), path.join(repo, f));
  }
  const script = path.join(repo, "server", "deploy", "oauth-lambda-deploy.sh");
  fs.writeFileSync(script, transform(fs.readFileSync(SCRIPT, "utf8")), { mode: 0o755 });
  // 스크립트는 같은 폴더의 개인정보 안내 확인 파일을 source한다. 사본에도 실제 파일을 같이 넣는다.
  fs.copyFileSync(path.join(ROOT, "server", "deploy", "document-notice-check.sh"), path.join(repo, "server", "deploy", "document-notice-check.sh"));
  spawnSync("git", ["-C", repo, "init", "-q"], { encoding: "utf8" });
  spawnSync("git", ["-C", repo, "add", "-A"], { encoding: "utf8" });
  spawnSync("git", ["-C", repo, "-c", "user.name=test", "-c", "user.email=test@example.invalid", "commit", "-q", "-m", "mutant base"], { encoding: "utf8" });
  return script;
}
const DROP_CHATGPT_WRITE = (s) => s.replace(`printf ',"OAUTH_CHATGPT_CLIENT_ID":"%s"' "$OAUTH_CHATGPT_CLIENT_ID"`, "true");
const GUARD_RETURNS_EARLY = (s) => s.replace("guard_known_names() {", "guard_known_names() {\n  return 0");

test("가드 시험(대조군): 변이가 없는 사본은 같은 입력에서 배포 준비까지 통과하고 환경에 ChatGPT ID를 넣는다", () => {
  const ctx = setup();
  fs.writeFileSync(path.join(ctx.state, "cur-OAUTH_CHATGPT_CLIENT_ID"), CHATGPT_OLD);
  const r = run(ctx, ["deploy", "--account", ACCOUNT], { fnExists: 1, script: mutantScript(ctx, (s) => s) });
  assert.equal(r.status, 0, r.stderr);
  const env = JSON.parse(fs.readFileSync(path.join(ctx.state, "last-env.json"), "utf8"));
  assert.equal(env.Variables.OAUTH_CHATGPT_CLIENT_ID, CHATGPT_OLD);
});

test("가드 시험: 환경 파일에서 함수의 알려진 이름이 빠지면 가드가 쓰기 전에 거부한다", () => {
  const ctx = setup();
  fs.writeFileSync(path.join(ctx.state, "cur-OAUTH_CHATGPT_CLIENT_ID"), CHATGPT_OLD);
  const r = run(ctx, ["deploy", "--account", ACCOUNT], { fnExists: 1, script: mutantScript(ctx, DROP_CHATGPT_WRITE) });
  assertRefused(r, /함수에 있는 OAUTH_CHATGPT_CLIENT_ID 이\(가\) 새 환경 파일에 없습니다/, "가드 거부");
});

test("가드 시험(반대 변이): 가드 본문을 바로 끝내면 같은 변이가 쓰기까지 나간다 (가드가 유일한 방어선임을 고정)", () => {
  const ctx = setup();
  fs.writeFileSync(path.join(ctx.state, "cur-OAUTH_CHATGPT_CLIENT_ID"), CHATGPT_OLD);
  const script = mutantScript(ctx, (s) => GUARD_RETURNS_EARLY(DROP_CHATGPT_WRITE(s)));
  const r = run(ctx, ["deploy", "--account", ACCOUNT], { fnExists: 1, script });
  assert.match(r.calls, / lambda update-function-code /, "가드를 끝내도 쓰기가 나가지 않으면 가드 시험이 의미가 없다");
});

// RPL-605 끄기: OAUTH_CHATGPT_CLIENT_OFF=true는 함수의 ChatGPT 클라이언트 값만 뺀다. 빈 값은 이어받고, 그 밖의 값은 AWS 호출 전에 거부한다.
const OFF_KEY = "OAUTH_CHATGPT_CLIENT_OFF";

test("ChatGPT 끄기: 켜져 있던 함수에 OFF=true를 주면 ID가 환경에서 빠지고, 나머지 이름은 그대로 남는다", () => {
  const r = runWithFunction({ OAUTH_CHATGPT_CLIENT_ID: CHATGPT_OLD, OAUTH_RECONSENT_URL: RECONSENT_URL }, { [OFF_KEY]: "true" });
  assert.equal(r.status, 0, r.stderr);
  assert.equal("OAUTH_CHATGPT_CLIENT_ID" in r.vars, false);
  assert.deepEqual(Object.keys(r.vars).sort(), [...REQUIRED_ENV, "OAUTH_RECONSENT_URL"].sort());
  assert.match(r.stderr, /ChatGPT 클라이언트: 꺼짐/);
  assert.match(r.stderr, /OAUTH_CHATGPT_CLIENT_ID: 바뀜/);
});

test("ChatGPT 끄기: 함수가 없는 새 배포에 OFF=true를 줘도 ID 없이 배포하고 꺼짐이라고 알린다", () => {
  const r = runWithFunction(null, { [OFF_KEY]: "true" });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(Object.keys(r.vars).sort(), [...REQUIRED_ENV].sort());
  assert.match(r.stderr, /ChatGPT 클라이언트: 꺼짐/);
});

test("ChatGPT 끄기: OFF를 빈 값으로 두면 함수의 ID를 그대로 이어받고 이어받음이라고만 알린다", () => {
  const r = runWithFunction({ OAUTH_CHATGPT_CLIENT_ID: CHATGPT_OLD }, { [OFF_KEY]: "" });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.vars.OAUTH_CHATGPT_CLIENT_ID, CHATGPT_OLD);
  assert.match(r.stderr, /ChatGPT 클라이언트: 이어받음/);
  assert.doesNotMatch(r.stderr, /ChatGPT 클라이언트: 꺼짐/);
});

test("ChatGPT 상태 한 줄: 입력한 값은 켜짐, 입력도 함수 값도 없으면 꺼짐으로 알린다", () => {
  const on = runWithFunction(null, { OAUTH_CHATGPT_CLIENT_ID: CHATGPT_ID });
  assert.equal(on.status, 0, on.stderr);
  assert.match(on.stderr, /ChatGPT 클라이언트: 켜짐/);
  const off = runWithFunction(null, {});
  assert.equal(off.status, 0, off.stderr);
  assert.match(off.stderr, /ChatGPT 클라이언트: 꺼짐 \(입력 없고 함수에도 없음\)/);
});

test("ChatGPT 끄기: OFF가 정확히 true도 빈 값도 아니면 AWS 호출 없이 중단하고 아무것도 바꾸지 않는다", () => {
  for (const v of ["false", "TRUE", "1", "yes", " true", "true "]) {
    const r = runWithFunction({ OAUTH_CHATGPT_CLIENT_ID: CHATGPT_OLD }, { [OFF_KEY]: v });
    assertRefused(r, new RegExp(OFF_KEY), JSON.stringify(v));
    assert.equal(r.calls, "", `${JSON.stringify(v)}: AWS 호출이 있었다`);
  }
});

test("ChatGPT 끄기: OFF=true와 OAUTH_CHATGPT_CLIENT_ID를 함께 주면 AWS 호출 없이 중단한다", () => {
  const r = runWithFunction({ OAUTH_CHATGPT_CLIENT_ID: CHATGPT_OLD }, { [OFF_KEY]: "true", OAUTH_CHATGPT_CLIENT_ID: CHATGPT_ID });
  assertRefused(r, /함께 줄 수 없습니다/, "동시 입력");
  assert.equal(r.calls, "");
});

test("ChatGPT 끄기: 함수의 ID가 형식에 어긋나거나 Claude ID와 같아도 OFF=true로 뺄 수 있다", () => {
  for (const broken of ["bad.chatgpt", CLIENT_ID, "a".repeat(65)]) {
    const r = runWithFunction({ OAUTH_CHATGPT_CLIENT_ID: broken }, { [OFF_KEY]: "true" });
    assert.equal(r.status, 0, `${broken.length}자: ${r.stderr}`);
    assert.equal("OAUTH_CHATGPT_CLIENT_ID" in r.vars, false);
  }
});

test("ChatGPT 끄기: Claude 클라이언트 ID(OAUTH_CLIENT_ID)와 다른 서버 값은 끌 때도 그대로 남는다", () => {
  const r = runWithFunction({ OAUTH_CHATGPT_CLIENT_ID: CHATGPT_OLD, OAUTH_RECONSENT_URL: RECONSENT_URL }, { [OFF_KEY]: "true" });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.vars.OAUTH_CLIENT_ID, CLIENT_ID);
  assert.equal(r.vars.OAUTH_RECONSENT_URL, RECONSENT_URL);
});

test("ChatGPT 끄기 변이: 끄기 분기를 지우면 같은 입력이 ID를 남긴다 (시험이 끄기 분기를 고정)", () => {
  const ctx = setup();
  fs.writeFileSync(path.join(ctx.state, "cur-OAUTH_CHATGPT_CLIENT_ID"), CHATGPT_OLD);
  const script = mutantScript(ctx, (s) => s.replace('  if [ "$OAUTH_CHATGPT_CLIENT_OFF" = true ]; then', '  if [ "$OAUTH_CHATGPT_CLIENT_OFF" = __no_such_value__ ]; then'));
  const r = run(ctx, ["deploy", "--account", ACCOUNT], { fnExists: 1, extraEnv: { [OFF_KEY]: "true" }, script });
  assert.equal(r.status, 0, r.stderr);
  const env = JSON.parse(fs.readFileSync(path.join(ctx.state, "last-env.json"), "utf8"));
  assert.equal(env.Variables.OAUTH_CHATGPT_CLIENT_ID, CHATGPT_OLD, "끄기 분기가 없으면 ID가 남아야 한다");
});

test("ChatGPT 끄기 가드 변이: 가드의 끄기 예외를 지우면 OFF=true 배포가 쓰기 전에 중단한다", () => {
  const ctx = setup();
  fs.writeFileSync(path.join(ctx.state, "cur-OAUTH_CHATGPT_CLIENT_ID"), CHATGPT_OLD);
  const script = mutantScript(ctx, (s) => s.replace('    if [ "$CHATGPT_DROPPED" = 1 ] && [ "$n" = OAUTH_CHATGPT_CLIENT_ID ]; then continue; fi\n', ""));
  const r = run(ctx, ["deploy", "--account", ACCOUNT], { fnExists: 1, extraEnv: { [OFF_KEY]: "true" }, script });
  assertRefused(r, /함수에 있는 OAUTH_CHATGPT_CLIENT_ID 이\(가\) 새 환경 파일에 없습니다/, "끄기 예외 없음");
});

// RPL-605 보강(검수 MINOR): 끄기와 함께 다른 이름이 환경 파일에서 빠지면 가드가 쓰기 전에 막아야 한다.
test("ChatGPT 끄기 + 다른 이름 빠짐: 재동의 주소가 환경 파일에서 빠지는 변이는 OFF=true 배포를 가드에서 막고 쓰기 0건", () => {
  const ctx = setup();
  fs.writeFileSync(path.join(ctx.state, "cur-OAUTH_CHATGPT_CLIENT_ID"), CHATGPT_OLD);
  fs.writeFileSync(path.join(ctx.state, "cur-OAUTH_RECONSENT_URL"), RECONSENT_URL);
  const script = mutantScript(ctx, (s) => s.replace(`printf ',"OAUTH_RECONSENT_URL":"%s"' "$OAUTH_RECONSENT_URL"`, "true"));
  const r = run(ctx, ["deploy", "--account", ACCOUNT], { fnExists: 1, extraEnv: { [OFF_KEY]: "true" }, script });
  assertRefused(r, /함수에 있는 OAUTH_RECONSENT_URL 이\(가\) 새 환경 파일에 없습니다/, "재동의 주소 빠짐");
  assert.equal(r.stderr.includes(RECONSENT_URL), false, "값이 출력됐다");
});

// RPL-605 보강(검수 MINOR): 모든 선택 설정을 켠 함수에서 끄면 ChatGPT ID만 빠지고 나머지 이름·값은 같아야 한다.
test("ChatGPT 끄기 전체 비교: 연결 해제·재동의·폐기 재처리·문서 권한을 모두 켠 함수에서 끄면 ChatGPT ID만 빠진다", () => {
  const since = String(Math.floor(Date.now() / 1000) - 9000); // 지난 시각의 기준 시각(이어받기 대상)
  const current = {
    OAUTH_DISCONNECT_ENABLED: "true",
    OAUTH_ORIGIN: ORIGIN,
    OAUTH_DISCONNECT_RETURN_URL: RETURN_URL,
    [ALLOW_KEY]: ALLOW_A,
    OAUTH_CHATGPT_CLIENT_ID: CHATGPT_OLD,
    OAUTH_RECONSENT_URL: RECONSENT_URL,
    OAUTH_REVOKE_RETRY_ENABLED: "true",
    OAUTH_DOCUMENT_SCOPES: "on",
    OAUTH_DOCUMENT_SCOPES_SINCE: since,
  };
  const before = runWithFunction(current);
  assert.equal(before.status, 0, before.stderr);
  assert.equal(before.vars.OAUTH_CHATGPT_CLIENT_ID, CHATGPT_OLD, "기준선에 ChatGPT ID가 있어야 한다");
  const after = runWithFunction(current, { [OFF_KEY]: "true" });
  assert.equal(after.status, 0, after.stderr);
  const expected = { ...before.vars };
  delete expected.OAUTH_CHATGPT_CLIENT_ID;
  assert.deepEqual(after.vars, expected, "ChatGPT ID 말고 다른 이름이나 값이 달라졌다");
  assert.equal(after.vars.OAUTH_CLIENT_ID, CLIENT_ID);
});

// RPL-647 후속: 보관 기간은 인프라(Terraform, u10 로그 그룹 14일)가 정본이다. 기존 로그 그룹의 보관 기간은 바꾸지 않는다.
const RETENTION_WRITE = / logs put-retention-policy /;
test("로그 그룹이 있고 보관 기간이 14일이면 put-retention-policy를 부르지 않는다", () => {
  const ctx = setup();
  seed(ctx, ["lg"]);
  const r = run(ctx, ["deploy", "--account", ACCOUNT], { fnExists: 1, logRetention: "14" });
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.calls, RETENTION_WRITE);
  assert.doesNotMatch(r.calls, / logs create-log-group /);
});

test("로그 그룹이 있으면 다른 보관 기간(예: 7일)이어도 바꾸지 않는다", () => {
  const ctx = setup();
  seed(ctx, ["lg"]);
  const r = run(ctx, ["deploy", "--account", ACCOUNT], { fnExists: 1, logRetention: "7" });
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.calls, RETENTION_WRITE);
});

test("로그 그룹이 있고 보관 기간이 없으면(무기한) 경고만 하고 바꾸지 않는다", () => {
  const ctx = setup();
  seed(ctx, ["lg"]);
  const r = run(ctx, ["deploy", "--account", ACCOUNT], { fnExists: 1, logRetention: "None" });
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.calls, RETENTION_WRITE);
  assert.match(r.stderr, /무기한/);
});

test("로그 그룹이 없으면 만들고 보관 기간을 14일로 설정한다(인프라와 같은 값)", () => {
  const ctx = setup();
  const r = run(ctx, ["deploy", "--account", ACCOUNT]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.calls, / logs create-log-group /);
  const puts = r.calls.split("\n").filter((l) => RETENTION_WRITE.test(l));
  assert.equal(puts.length, 1);
  assert.match(puts[0], /--retention-in-days 14\b/);
  assert.doesNotMatch(puts[0], /--retention-in-days 7\b/);
});

// 로그 그룹을 만든 뒤 보관 기간 설정이 실패하면, 무엇이 남았는지 알려 주고 함수는 쓰지 않는다 (RPL-647 후속).
test("로그 그룹 보관 기간 설정이 실패하면 남은 것(로그 그룹)을 알려 주고 함수는 쓰지 않는다", () => {
  const ctx = setup();
  const r = run(ctx, ["deploy", "--account", ACCOUNT], { fnExists: 0, retentionFail: "1" });
  assert.notEqual(r.status, 0, r.stdout);
  assert.match(r.stderr, /로그 그룹 .*만들어졌고.*보관 기간 14일 설정이 실패/);
  assert.match(r.stderr, /함수 코드·설정은 아직 쓰지 않았다/);
  assert.doesNotMatch(r.calls, /CALL .* (create-function|update-function-code|update-function-configuration)\b/);
});

// 이미 켜짐 면제 (PR 840 MINOR 2, OAuth): 현재 기준 시각이 올바를 때만 켜진 것으로 본다.
test("문서 권한 면제: 현재 기준 시각이 깨졌으면 켜진 것으로 보지 않아 개인정보 안내 날짜를 요구한다", () => {
  const recent = String(Math.floor(Date.now() / 1000) - 60);
  assertRefused(runWithFunction({ OAUTH_DOCUMENT_SCOPES: "on", OAUTH_DOCUMENT_SCOPES_SINCE: "broken" }, { OAUTH_DOCUMENT_SCOPES: "on", OAUTH_DOCUMENT_SCOPES_SINCE: recent }), /OAUTH_DOCUMENT_NOTICE_DATE/, "broken since");
});

// 기존 로그 그룹의 보관 기간은 OAuth 도구가 바꾸지 않는다 (소유 태그가 Terraform 그룹과 구분되지 않는다). 있든 없든 쓰기 0건.
test("기존 로그 그룹: 보관 기간이 있든 없든 OAuth 도구는 쓰지 않는다", () => {
  const set = setup(); seed(set, ["lg"]);
  const none = run(set, ["deploy", "--account", ACCOUNT], { fnExists: 0, logRetention: "" });
  assert.equal(none.status, 0, none.stderr);
  assert.doesNotMatch(none.calls, RETENTION_WRITE);
  const kept = setup(); seed(kept, ["lg"]);
  const has = run(kept, ["deploy", "--account", ACCOUNT], { fnExists: 0, logRetention: "14" });
  assert.equal(has.status, 0, has.stderr);
  assert.doesNotMatch(has.calls, /logs put-retention-policy/);
});

test("문서 권한 켜기: 허용 계정 목록이 없거나 틀리면 AWS를 바꾸기 전에 멈추고 값을 출력하지 않는다 (RPL-633)", () => {
  const [S, T] = ["OAUTH_DOCUMENT_SCOPES", "OAUTH_DOCUMENT_SCOPES_SINCE"];
  const recent = String(Math.floor(Date.now() / 1000) - 60);
  for (const list of [undefined, "", "all", "c".repeat(64) + ",zz", "C".repeat(64)]) {
    const input = { [S]: "on", [T]: recent, [N]: "2000-01-01" };
    if (list !== undefined) input.OHMYAI_DOCUMENT_HUB_ACCOUNT_HASHES = list;
    const direct = run(setup(), ["deploy", "--account", ACCOUNT], { fnExists: 0, extraEnv: input });
    const out = direct.stderr + direct.stdout;
    assert.notEqual(direct.status, 0, JSON.stringify(list));
    assert.match(out, /OHMYAI_DOCUMENT_HUB_ACCOUNT_HASHES/, JSON.stringify(list));
    assert.doesNotMatch(direct.calls, /update-function|create-function|put-retention/, "AWS를 바꾸기 전에 멈춘다");
    if (list) assert.equal(out.includes(list), false, "값을 출력하지 않는다");
  }
});

test("허용 계정 목록: 이미 켜진 함수에서 목록이 바뀌면 '바뀜', 같으면 '그대로'를 값 없이 알린다 (RPL-633)", () => {
  const [S, T] = ["OAUTH_DOCUMENT_SCOPES", "OAUTH_DOCUMENT_SCOPES_SINCE"];
  const old = String(Math.floor(Date.now() / 1000) - 9000);
  const current = { [S]: "on", [T]: old, OHMYAI_DOCUMENT_HUB_ACCOUNT_HASHES: "c".repeat(64) };
  const NEW_LIST = "e".repeat(64);
  const changed = runWithFunction(current, { OHMYAI_DOCUMENT_HUB_ACCOUNT_HASHES: NEW_LIST });
  const outChanged = changed.stdout + changed.stderr;
  assert.equal(changed.status, 0, outChanged);
  assert.match(outChanged, /허용 계정 목록: 바뀜/);
  assert.equal(outChanged.includes(NEW_LIST), false, "값을 출력하지 않는다");
  const kept = runWithFunction(current, {});
  const outKept = kept.stdout + kept.stderr;
  assert.equal(kept.status, 0, outKept);
  assert.match(outKept, /허용 계정 목록: 그대로/);
});

