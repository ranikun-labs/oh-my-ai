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
    if [ -f "$S/lg" ]; then echo "$FAKE_LOG_GROUP"; fi ;;
  logs:list-tags-for-resource)
    echo "$FAKE_LOG_TAG_VALUE" ;;
  logs:create-log-group)
    touch "$S/lg" ;;
  logs:put-retention-policy)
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
    FAKE_ROLE_TAG_VALUE: "password-dev",
    FAKE_FN_TAG_VALUE: "password-dev",
    FAKE_LOG_TAG_VALUE: "password-dev",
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
    OAUTH_CONSENT_PATH: CONSENT_PATH,
    OAUTH_IDENTITY_LOGIN_URL: IDENTITY_LOGIN_URL,
    OAUTH_HANDOFF_TABLE: TABLE_HANDOFF,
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

// RPL-447: 연결 해제 스위치는 정확히 "true"일 때만 함수 환경에 들어간다(앱은 값이 정확히 "true"일 때만 연다).
test("DISC (a): OAUTH_DISCONNECT_ENABLED가 없으면 함수 환경에 키가 없다(기본 꺼짐 유지)", () => {
  const ctx = setup();
  const r = run(ctx, ["deploy", "--account", ACCOUNT]);
  assert.equal(r.status, 0, r.stderr);
  const env = JSON.parse(fs.readFileSync(path.join(ctx.state, "last-env.json"), "utf8"));
  assert.equal("OAUTH_DISCONNECT_ENABLED" in env.Variables, false);
  assert.deepEqual(Object.keys(env.Variables).sort(), [...REQUIRED_ENV].sort());
});

test("DISC (b): OAUTH_DISCONNECT_ENABLED=true이고 두 값이 있으면 키가 \"true\"로 들어간다", () => {
  const ctx = setup();
  const r = run(ctx, ["deploy", "--account", ACCOUNT], {
    extraEnv: { OAUTH_DISCONNECT_ENABLED: "true", OAUTH_ORIGIN: ORIGIN, OAUTH_DISCONNECT_RETURN_URL: RETURN_URL },
  });
  assert.equal(r.status, 0, r.stderr);
  const env = JSON.parse(fs.readFileSync(path.join(ctx.state, "last-env.json"), "utf8"));
  assert.equal(env.Variables.OAUTH_DISCONNECT_ENABLED, "true");
  assert.equal(env.Variables.OAUTH_ORIGIN, ORIGIN);
  assert.equal(env.Variables.OAUTH_DISCONNECT_RETURN_URL, RETURN_URL);
  assert.equal(r.stdout.includes(ORIGIN) || r.stderr.includes(ORIGIN), false, "값이 출력됐다");
});

test("DISC (c): OAUTH_DISCONNECT_ENABLED=true인데 두 값 중 하나가 없으면 AWS 호출 0건으로 중단한다", () => {
  const onlyOrigin = setup();
  const r1 = run(onlyOrigin, ["deploy", "--account", ACCOUNT], { extraEnv: { OAUTH_DISCONNECT_ENABLED: "true", OAUTH_ORIGIN: ORIGIN } });
  assert.notEqual(r1.status, 0);
  assert.match(r1.stderr, /OAUTH_DISCONNECT_ENABLED=true/);
  assert.equal(r1.calls, "", "AWS 호출이 있었다(RETURN_URL 없음)");
  const onlyReturn = setup();
  const r2 = run(onlyReturn, ["deploy", "--account", ACCOUNT], { extraEnv: { OAUTH_DISCONNECT_ENABLED: "true", OAUTH_DISCONNECT_RETURN_URL: RETURN_URL } });
  assert.notEqual(r2.status, 0);
  assert.match(r2.stderr, /OAUTH_DISCONNECT_ENABLED=true/);
  assert.equal(r2.calls, "", "AWS 호출이 있었다(ORIGIN 없음)");
});

test("DISC (d): \"TRUE\"·\"1\" 등 정확히 true가 아닌 값이면 AWS 호출 0건으로 중단하고 값을 출력하지 않는다", () => {
  const probe = "DISC-PROBE-VALUE";
  for (const bad of ["TRUE", "1", "yes", "on", "True", " true", probe]) {
    const ctx = setup();
    const r = run(ctx, ["deploy", "--account", ACCOUNT], {
      extraEnv: { OAUTH_DISCONNECT_ENABLED: bad, OAUTH_ORIGIN: ORIGIN, OAUTH_DISCONNECT_RETURN_URL: RETURN_URL },
    });
    assert.notEqual(r.status, 0, bad);
    assert.match(r.stderr, /OAUTH_DISCONNECT_ENABLED는 정확히 true/, bad);
    assert.equal(r.calls, "", `${JSON.stringify(bad)}: AWS 호출이 있었다`);
    assert.equal(r.stdout.includes(probe) || r.stderr.includes(probe), false, "값이 출력됐다");
  }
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
