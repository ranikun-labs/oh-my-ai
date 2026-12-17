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
const NAME = "ranikun-remote-harness-pilot-oauth";
const REGION = "ap-northeast-2";
const ROLE = `${NAME}-${REGION}-exec`;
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
const REQUIRED_ENV = ["OAUTH_ISSUER", "OAUTH_RESOURCE_ID", "OAUTH_CLIENT_ID", "OAUTH_TOKEN_TABLE", "OAUTH_ACCOUNT_STATUS_TABLE", "OAUTH_CONSENT_TABLE", "OAUTH_PROVIDER_JWK_PARAM", "OAUTH_COOKIE_KEYS_PARAM"];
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
      *FunctionArn*) echo "arn:aws:lambda:$REG:$FAKE_ACCOUNT:function:$FAKE_FN_NAME" ;;
      *Description*) if [ -f "$S/desc" ]; then cat "$S/desc"; else echo "$FAKE_DESC"; fi ;;
      *) echo "Active" ;;
    esac ;;
  lambda:list-tags)
    case "$*" in
      *Tags.ManagedBy*) echo "$FAKE_FN_TAG_MANAGED" ;;
      *) echo "$FAKE_FN_TAG_PROJECT" ;;
    esac ;;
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
    case "$*" in
      *ManagedBy*) echo "$FAKE_ROLE_TAG_MANAGED" ;;
      *) echo "$FAKE_ROLE_TAG_PROJECT" ;;
    esac ;;
  iam:create-role|iam:put-role-policy)
    touch "$S/iam-write-called" ;;
  logs:describe-log-groups)
    if [ -f "$S/lg" ]; then echo "$FAKE_LOG_GROUP"; fi ;;
  logs:list-tags-for-resource)
    case "$*" in
      *tags.ManagedBy*) echo "$FAKE_FN_TAG_MANAGED" ;;
      *) echo "$FAKE_FN_TAG_PROJECT" ;;
    esac ;;
  logs:create-log-group)
    touch "$S/lg" ;;
  logs:put-retention-policy)
    : ;;
  *) echo "unexpected call $SVC $SUB" >&2; exit 2 ;;
esac
exit 0
`;

const FAKE_NPM = `#!/usr/bin/env bash
echo "NPM $*" >> "$FAKE_LOG"
mkdir -p node_modules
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

function run(ctx, args, { enable = true, fnExists = 0, url = 0, roleExists = 1, extraEnv = {}, omitEnv = [], account = ACCOUNT } = {}) {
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
    FAKE_ROLE_TAG_PROJECT: "remote-harness-pilot",
    FAKE_ROLE_TAG_MANAGED: "script",
    FAKE_FN_TAG_PROJECT: "remote-harness-pilot",
    FAKE_FN_TAG_MANAGED: "script",
    FAKE_LOG_GROUP: LOG_GROUP,
    FAKE_DESC: `src=${HEAD_SHA}`,
    FAKE_DESC_STICKY: "0",
    OAUTH_TOKEN_TABLE: TABLE_TOKEN,
    OAUTH_ACCOUNT_STATUS_TABLE: TABLE_ACCOUNT,
    OAUTH_RESOURCE_ID: RESOURCE_ID,
    OAUTH_CLIENT_ID: CLIENT_ID,
    OAUTH_CONSENT_TABLE: TABLE_CONSENT,
    OAUTH_PROVIDER_JWK_PARAM: JWK_PARAM,
    OAUTH_COOKIE_KEYS_PARAM: COOKIE_PARAM,
    ...extraEnv,
  };
  for (const k of omitEnv) delete env[k];
  // 켜짐은 --enable 인자로 준다. OFF 시험은 인자와 환경변수 모두 없는 상태를 만든다.
  const cliArgs = enable ? [args[0], "--enable", ...args.slice(1)] : args;
  const result = spawnSync("bash", [SCRIPT, ...cliArgs], { env, encoding: "utf8" });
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
  const r = run(ctx, ["deploy", "--account", ACCOUNT], { roleExists: 1, extraEnv: { FAKE_ROLE_TAG_PROJECT: "" } });
  assert.notEqual(r.status, 0);
  assert.doesNotMatch(r.calls, writeCalls);
});

test("ON: 기존 함수의 소유 태그가 다르면 update·생성 전에 중단한다", () => {
  const ctx = setup();
  const r = run(ctx, ["deploy", "--account", ACCOUNT], { fnExists: 1, extraEnv: { FAKE_FN_TAG_MANAGED: "manual" } });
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
  for (const missing of REQUIRED_ENV.filter((n) => n !== "OAUTH_ISSUER")) {
    const ctx = setup();
    const r = run(ctx, ["deploy", "--account", ACCOUNT], { omitEnv: [missing] });
    assert.notEqual(r.status, 0, missing);
    assert.match(r.stderr, new RegExp(missing));
    assert.equal(r.calls, "", `${missing}: AWS 호출이 있었다`);
  }
});

test("ON: OAUTH_RESOURCE_ID가 https가 아니면 AWS 호출 없이 중단한다", () => {
  const ctx = setup();
  const r = run(ctx, ["deploy", "--account", ACCOUNT], { extraEnv: { OAUTH_RESOURCE_ID: "http://mcp.example.invalid/mcp" } });
  assert.notEqual(r.status, 0);
  assert.equal(r.calls, "");
});

test("ON: 환경변수 값은 stdout·stderr·호출 인자에 나오지 않고, 함수 환경 파일에는 조립이 읽는 이름 8개만 있다", () => {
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

test("ON: OAUTH_ORIGIN과 OAUTH_DISCONNECT_RETURN_URL을 함께 주면 10개가 들어가고, 하나만 주면 AWS 호출 없이 중단한다", () => {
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
  for (const p of oauthPaths) assert.ok(mcpPaths.includes(p), `${p} 가 MCP 패키지 입력에 없다`);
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

// ---- RPL-525 수정: 실행 역할 이름과 태그 기대값을 입력으로 받는다(입력이 없으면 기존 규칙).
test("R1 FAIL→PASS: OAUTH_EXEC_ROLE 입력이 있으면 그 이름의 역할을 찾는다(기본 규칙은 찾지 않는다)", () => {
  const ctx = setup();
  const r = run(ctx, ["deploy", "--account", ACCOUNT], { extraEnv: { OAUTH_EXEC_ROLE: "dev-platform-oauth-exec" } });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.calls, /iam get-role --role-name dev-platform-oauth-exec/);
  assert.doesNotMatch(r.calls, new RegExp(`iam get-role --role-name ${ROLE}\\b`));
});

test("R2: 역할 입력이 없으면 기존 기본 규칙(<함수명>-<리전>-exec)을 그대로 쓴다", () => {
  const ctx = setup();
  const r = run(ctx, ["deploy", "--account", ACCOUNT]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.calls, new RegExp(`iam get-role --role-name ${ROLE}\\b`));
});

test("R3: 역할 이름 형식이 잘못되면 AWS 쓰기 전에 중단한다", () => {
  const ctx = setup();
  const r = run(ctx, ["deploy", "--account", ACCOUNT], { extraEnv: { OAUTH_EXEC_ROLE: "bad role;x" } });
  assert.notEqual(r.status, 0);
  assert.doesNotMatch(r.calls, / lambda create-function | lambda update-function-code | iam /);
});

test("R4 FAIL→PASS: OAUTH_TAG_PROJECT 입력이 기대값이 되어, 역할 태그와 다르면 쓰기 전에 중단한다", () => {
  const ctx = setup();
  const r = run(ctx, ["deploy", "--account", ACCOUNT], { extraEnv: { OAUTH_TAG_PROJECT: "some-other-project" } });
  assert.notEqual(r.status, 0);
  assert.doesNotMatch(r.calls, / lambda create-function | lambda update-function-code /);
});

test("D1 FAIL→PASS: DEV 함수 이름 dev-platform-oauth와 역할 입력을 같이 주면 그 이름으로 생성한다", () => {
  const ctx = setup();
  const r = run(ctx, ["deploy", "--account", ACCOUNT, "--name", "dev-platform-oauth"], {
    extraEnv: { OAUTH_EXEC_ROLE: "dev-platform-oauth-exec" },
  });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.calls, / lambda create-function --function-name dev-platform-oauth /);
  assert.match(r.calls, /iam get-role --role-name dev-platform-oauth-exec/);
});
