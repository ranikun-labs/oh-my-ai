#!/usr/bin/env node
// server/deploy/lambda-pilot.sh OAuth MCP 설정 단위 시험 (RPL-545). 실제 AWS·npm 네트워크를 쓰지 않는다.
// PATH 앞에 가짜 aws·npm·zip을 두고 호출 줄을 기록한다. 시험 값은 example.invalid 같은 가짜 값이다.
// 확인하는 것: 필수값 누락·형식 오류·역할 미지정은 쓰기 전에 거부, 재배포 때 OAuth 값 유지,
// OAuth를 끈 기본 경로는 환경 파일이 기존 형식 그대로, 값(토큰·주소·테이블)은 출력하지 않는다.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, "..");
const SCRIPT = path.join(ROOT, "server", "deploy", "lambda-pilot.sh");
const ACCOUNT = "123456789012"; // 시험용 예시 계정 ID
const NAME = "dev-platform-mcp-resource";
const ROLE_ARN = `arn:aws:iam::${ACCOUNT}:role/${NAME}`;
const RESOURCE_ID = "https://mcp.example.invalid/mcp";
const METADATA_URL = "https://oauth.example.invalid/.well-known/oauth-protected-resource";
const TABLE_TOKEN = "example-oauth-state-table";
const TABLE_ACCOUNT = "example-account-status-table";
const MCP_HOST = "abc123.lambda-url.ap-northeast-2.on.aws"; // 가짜 Function URL 호스트 (fake aws가 돌려준다)
const EXISTING_TOKEN = "existing-token-for-test-0001";
const ALLOWLIST = "example-owner/example-repo";
const HEAD_SHA = spawnSync("git", ["-C", ROOT, "rev-parse", "HEAD"], { encoding: "utf8" }).stdout.trim();

const ONE = {
  OAUTH_MCP_AUTH: "on",
  OAUTH_RESOURCE_ID: RESOURCE_ID,
  OAUTH_RESOURCE_METADATA_URL: METADATA_URL,
  OAUTH_TOKEN_TABLE: TABLE_TOKEN,
  OAUTH_ACCOUNT_STATUS_TABLE: TABLE_ACCOUNT,
};

// 가짜 aws. 호출 줄을 기록하고, 함수·URL·역할·로그 그룹 존재는 표식 파일과 환경변수로 흉내 낸다.
// 함수 환경변수는 FAKE_VAR_<이름> 환경변수로 준다(조회 시 그 값을 돌려준다).
const FAKE_AWS = String.raw`#!/usr/bin/env bash
S="$FAKE_STATE"
echo "CALL $*" >> "$FAKE_LOG"
for a in "$@"; do
  case "$a" in
    file://*)
      f="$(printf '%s' "$a" | sed 's|^file://||')"
      if [ -f "$f" ] && grep -q '"Variables"' "$f"; then cp "$f" "$S/last-env.json"; fi ;;
  esac
done
REG=""
while [ "$1" = "--profile" ] || [ "$1" = "--region" ]; do
  if [ "$1" = "--region" ]; then REG="$2"; fi
  shift 2
done
SVC="$1"; SUB="$2"
fail() { echo "ResourceNotFoundException: not found" >&2; exit 254; }
fn_exists() { [ "$FAKE_FN_EXISTS" = "1" ] || [ -f "$S/fn" ]; }
url_exists() { [ "$FAKE_URL" = "1" ] || [ -f "$S/url" ]; }
role_exists() { [ "$FAKE_ROLE_EXISTS" = "1" ] || [ -f "$S/role" ]; }
store_desc() {
  prev=""
  for a in "$@"; do
    if [ "$prev" = "--description" ]; then printf '%s' "$a" > "$S/desc"; fi
    prev="$a"
  done
}
if [ "$SVC" = sts ]; then echo "$FAKE_ACCOUNT"; exit 0; fi
case "$SVC:$SUB" in
  lambda:get-function-configuration)
    if ! fn_exists; then fail; fi
    case "$*" in
      *Environment.Variables.*)
        key="$(printf '%s' "$*" | sed -n 's/.*Environment\.Variables\.\([A-Z_]*\).*/\1/p')"
        v="$(printenv "FAKE_VAR_$key" || true)"
        if [ -n "$v" ]; then printf '%s' "$v"; else echo None; fi ;;
      *FunctionArn*) echo "arn:aws:lambda:$REG:$FAKE_ACCOUNT:function:$FAKE_FN_NAME" ;;
      *Description*) if [ -f "$S/desc" ]; then cat "$S/desc"; else printf '%s' "$FAKE_DESC"; fi ;;
      *) echo Active ;;
    esac ;;
  lambda:list-tags)
    case "$*" in *ManagedBy*) echo script ;; *) echo remote-harness-pilot ;; esac ;;
  lambda:get-function-url-config)
    if ! url_exists; then fail; fi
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
  lambda:get-function-concurrency)
    echo 2 ;;
  lambda:put-function-concurrency|lambda:add-permission)
    : ;;
  iam:get-role)
    if ! role_exists; then fail; fi
    case "$*" in *Role.Arn*) echo "arn:aws:iam::$FAKE_ACCOUNT:role/$FAKE_ROLE_NAME" ;; *) echo '{}' ;; esac ;;
  iam:list-role-tags)
    case "$*" in *ManagedBy*) echo script ;; *) echo remote-harness-pilot ;; esac ;;
  iam:create-role|iam:put-role-policy|iam:delete-role|iam:delete-role-policy)
    touch "$S/iam-write"; echo '{}' ;;
  logs:describe-log-groups)
    if [ -f "$S/lg" ]; then echo "$FAKE_LOG_GROUP"; fi ;;
  logs:list-tags-for-resource)
    case "$*" in *ManagedBy*) echo script ;; *) echo remote-harness-pilot ;; esac ;;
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

// 쓰기 호출(Lambda·로그·URL·동시 실행·역할). 조회 호출은 제외한다.
const WRITE = /CALL .* (create-function|update-function-code|update-function-configuration|create-log-group|put-retention-policy|create-function-url-config|add-permission|put-function-concurrency|delete-function|delete-function-url-config|remove-permission)\b/;
// IAM 쓰기 호출. 지정 역할 경로에서는 한 건도 없어야 한다.
const IAM_WRITE = /CALL .* iam (create|put|delete|attach|detach|tag|untag|update)-/;

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lambda-pilot-oauth-test-"));
  const bin = path.join(dir, "bin");
  const state = path.join(dir, "state");
  fs.mkdirSync(bin);
  fs.mkdirSync(state);
  for (const [name, body] of [["aws", FAKE_AWS], ["npm", FAKE_NPM], ["zip", FAKE_ZIP]]) {
    fs.writeFileSync(path.join(bin, name), body, { mode: 0o755 });
  }
  return { dir, bin, state, log: path.join(dir, "calls.log"), envFile: path.join(state, "last-env.json") };
}

// 환경은 새로 만든다(process.env를 그대로 넘기지 않는다). 그래서 개발자 셸의 OAUTH_* 값이 시험에 새지 않는다.
function run(ctx, args, { fnExists = 0, url = 0, extraEnv = {} } = {}) {
  const env = {
    PATH: `${ctx.bin}:${process.env.PATH}`,
    HOME: ctx.dir,
    TMPDIR: ctx.dir,
    LAMBDA_PILOT_SKIP_SMOKE: "1",
    LAMBDA_PILOT_RETRY_SLEEP: "0",
    OHMYAI_KNOWLEDGE_PUBLIC_ALLOWLIST: ALLOWLIST,
    FAKE_LOG: ctx.log,
    FAKE_STATE: ctx.state,
    FAKE_ACCOUNT: ACCOUNT,
    FAKE_FN_NAME: NAME,
    FAKE_FN_EXISTS: String(fnExists),
    FAKE_URL: String(url),
    FAKE_ROLE_EXISTS: "1",
    FAKE_ROLE_NAME: NAME,
    FAKE_LOG_GROUP: `/aws/lambda/${NAME}`,
    FAKE_DESC: `src=${HEAD_SHA}`,
    ...extraEnv,
  };
  const result = spawnSync("bash", [SCRIPT, ...args], { env, encoding: "utf8" });
  const calls = fs.existsSync(ctx.log) ? fs.readFileSync(ctx.log, "utf8") : "";
  const written = fs.existsSync(ctx.envFile) ? JSON.parse(fs.readFileSync(ctx.envFile, "utf8")).Variables : null;
  return { status: result.status, out: result.stdout + result.stderr, calls, written };
}

const DEPLOY = ["deploy", "--account", ACCOUNT, "--name", NAME, "--role-arn", ROLE_ARN];

test("OFF 기본: 환경 파일은 기존 형식 그대로(OAuth 키 없음, 토큰·호스트·허용 목록만)", () => {
  const ctx = setup();
  const r = run(ctx, ["deploy", "--account", ACCOUNT, "--name", NAME]);
  assert.equal(r.status, 0, r.out);
  const raw = fs.readFileSync(ctx.envFile, "utf8");
  assert.match(raw, new RegExp(`^\\{"Variables":\\{"REMOTE_HARNESS_PILOT_TOKEN":"[0-9a-f]{64}","REMOTE_HARNESS_ALLOWED_HOSTS":"${MCP_HOST}","OHMYAI_KNOWLEDGE_PUBLIC_ALLOWLIST":"${ALLOWLIST}"\\}\\}$`));
  assert.doesNotMatch(raw, /OAUTH_/);
});

test("OFF 명시: OAUTH_MCP_AUTH=off면 OAuth 키를 넣지 않는다", () => {
  const ctx = setup();
  const r = run(ctx, ["deploy", "--account", ACCOUNT, "--name", NAME], { extraEnv: { ...ONE, OAUTH_MCP_AUTH: "off" } });
  assert.equal(r.status, 0, r.out);
  assert.ok(r.written, "환경 파일이 있어야 한다");
  assert.equal(Object.keys(r.written).some(k => k.startsWith("OAUTH_")), false);
});

test("ON 생성: 5개 값이 함께 들어가고, 지정한 역할을 쓰며, 역할·정책은 만들거나 바꾸지 않는다", () => {
  const ctx = setup();
  const r = run(ctx, DEPLOY, { extraEnv: ONE });
  assert.equal(r.status, 0, r.out);
  assert.equal(r.written.OAUTH_MCP_AUTH, "on");
  assert.equal(r.written.OAUTH_RESOURCE_ID, RESOURCE_ID);
  assert.equal(r.written.OAUTH_RESOURCE_METADATA_URL, METADATA_URL);
  assert.equal(r.written.OAUTH_TOKEN_TABLE, TABLE_TOKEN);
  assert.equal(r.written.OAUTH_ACCOUNT_STATUS_TABLE, TABLE_ACCOUNT);
  assert.ok(r.calls.includes(`--role ${ROLE_ARN}`), "create-function이 지정 역할 ARN을 써야 한다");
  assert.doesNotMatch(r.calls, IAM_WRITE, "IAM 쓰기 호출이 한 건도 없어야 한다");
});

test("ON 재배포: OAuth 입력이 없어도 함수에 있던 OAuth 값과 토큰을 그대로 유지한다", () => {
  const ctx = setup();
  const existing = {
    FAKE_VAR_OAUTH_MCP_AUTH: "on",
    FAKE_VAR_OAUTH_RESOURCE_ID: RESOURCE_ID,
    FAKE_VAR_OAUTH_RESOURCE_METADATA_URL: METADATA_URL,
    FAKE_VAR_OAUTH_TOKEN_TABLE: TABLE_TOKEN,
    FAKE_VAR_OAUTH_ACCOUNT_STATUS_TABLE: TABLE_ACCOUNT,
    FAKE_VAR_REMOTE_HARNESS_PILOT_TOKEN: EXISTING_TOKEN,
    FAKE_VAR_REMOTE_HARNESS_ALLOWED_HOSTS: MCP_HOST,
  };
  const r = run(ctx, DEPLOY, { fnExists: 1, url: 1, extraEnv: existing });
  assert.equal(r.status, 0, r.out);
  assert.equal(r.written.REMOTE_HARNESS_PILOT_TOKEN, EXISTING_TOKEN, "재배포로 토큰이 바뀌면 안 된다");
  assert.equal(r.written.OAUTH_RESOURCE_ID, RESOURCE_ID);
  assert.equal(r.written.OAUTH_RESOURCE_METADATA_URL, METADATA_URL);
  assert.equal(r.written.OAUTH_TOKEN_TABLE, TABLE_TOKEN);
  assert.equal(r.written.OAUTH_ACCOUNT_STATUS_TABLE, TABLE_ACCOUNT);
  assert.doesNotMatch(r.calls, /CALL .* create-function /, "기존 함수는 update 경로를 써야 한다");
  assert.doesNotMatch(r.calls, IAM_WRITE);
});

test("ON 필수값 누락: 값 4개 중 하나가 없으면 AWS 쓰기 전에 중단한다 (플래그 누락은 꺼짐이다)", () => {
  for (const omit of Object.keys(ONE).filter(k => k !== "OAUTH_MCP_AUTH")) {
    const ctx = setup();
    const extra = { ...ONE };
    delete extra[omit];
    const r = run(ctx, DEPLOY, { extraEnv: extra });
    assert.notEqual(r.status, 0, `${omit} 누락인데 성공했다`);
    assert.doesNotMatch(r.calls, WRITE, `${omit} 누락: 쓰기 호출이 있었다`);
    assert.doesNotMatch(r.calls, IAM_WRITE, `${omit} 누락: IAM 쓰기 호출이 있었다`);
    assert.equal(r.written, null, `${omit} 누락: 환경 파일이 만들어졌다`);
  }
});

test("ON 형식 오류: https 아님·query 포함·테이블 이름 오류·플래그 값 오류는 쓰기 전에 중단한다", () => {
  const cases = [
    { OAUTH_RESOURCE_ID: "http://mcp.example.invalid/mcp" },
    { OAUTH_RESOURCE_ID: "https://mcp.example.invalid/mcp?x=1" },
    { OAUTH_RESOURCE_METADATA_URL: "http://oauth.example.invalid/prm" },
    { OAUTH_TOKEN_TABLE: "bad table;drop" },
    { OAUTH_ACCOUNT_STATUS_TABLE: "ab" },
    { OAUTH_MCP_AUTH: "yes" },
  ];
  for (const bad of cases) {
    const ctx = setup();
    const r = run(ctx, DEPLOY, { extraEnv: { ...ONE, ...bad } });
    assert.notEqual(r.status, 0, JSON.stringify(bad));
    assert.doesNotMatch(r.calls, WRITE, JSON.stringify(bad));
    assert.doesNotMatch(r.calls, IAM_WRITE, JSON.stringify(bad));
    assert.equal(r.written, null, JSON.stringify(bad));
    for (const v of Object.values(bad)) {
      assert.equal(r.out.includes(v), false, "오류 문구에 설정 값이 나오면 안 된다");
    }
  }
});

test("ON 역할 미지정: 생성되는 기본 역할로는 OAuth를 켜지 않는다 (쓰기 전 중단)", () => {
  const ctx = setup();
  const r = run(ctx, ["deploy", "--account", ACCOUNT, "--name", NAME], { extraEnv: ONE });
  assert.notEqual(r.status, 0);
  assert.doesNotMatch(r.calls, WRITE);
  assert.doesNotMatch(r.calls, IAM_WRITE);
});

test("ON 함수 이름 기본값: --name 없이 켜면 중단한다 (기본값 없음)", () => {
  const ctx = setup();
  const r = run(ctx, ["deploy", "--account", ACCOUNT, "--role-arn", ROLE_ARN], { extraEnv: ONE });
  assert.notEqual(r.status, 0);
  assert.doesNotMatch(r.calls, WRITE);
});

test("--role-arn 계정이 --account와 다르면 AWS를 부르기 전에 중단한다", () => {
  const ctx = setup();
  const wrong = `arn:aws:iam::999999999999:role/${NAME}`;
  const r = run(ctx, ["deploy", "--account", ACCOUNT, "--name", NAME, "--role-arn", wrong], { extraEnv: ONE });
  assert.notEqual(r.status, 0);
  assert.equal(r.calls, "", "AWS 호출이 한 건도 없어야 한다");
});

test("check-config: AWS 쓰기 없이 OAuth 설정을 검사하고 통과를 알린다", () => {
  const ctx = setup();
  const r = run(ctx, ["check-config", "--account", ACCOUNT, "--name", NAME, "--role-arn", ROLE_ARN], { extraEnv: ONE });
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /설정 검사 통과/);
  assert.doesNotMatch(r.calls, WRITE);
  assert.doesNotMatch(r.calls, IAM_WRITE);
});

test("값 비노출: 성공 출력(stdout·stderr)에 토큰 형식·설정 주소·테이블 이름이 나오지 않는다", () => {
  const ctx = setup();
  const r = run(ctx, DEPLOY, { extraEnv: ONE });
  assert.equal(r.status, 0, r.out);
  assert.doesNotMatch(r.out, /[0-9a-f]{64}/, "토큰 형식 값이 출력에 있으면 안 된다");
  for (const v of [RESOURCE_ID, METADATA_URL, TABLE_TOKEN, TABLE_ACCOUNT]) {
    assert.equal(r.out.includes(v), false, "설정 값이 출력에 나오면 안 된다");
  }
});

test("지정한 역할 ARN과 실제 역할이 다르면 쓰기 전에 중단한다", () => {
  const ctx = setup();
  // fake는 역할 이름 FAKE_ROLE_NAME으로 ARN을 만든다. 다른 이름을 주면 실제 ARN과 달라진다.
  const r = run(ctx, DEPLOY, { extraEnv: { ...ONE, FAKE_ROLE_NAME: "other-role-name" } });
  assert.notEqual(r.status, 0);
  assert.doesNotMatch(r.calls, WRITE);
  assert.doesNotMatch(r.calls, IAM_WRITE);
});
