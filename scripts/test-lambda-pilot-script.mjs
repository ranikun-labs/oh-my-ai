#!/usr/bin/env node
// server/deploy/lambda-pilot.sh 단위 시험 (RPL-292). 실제 AWS·npm 네트워크를 쓰지 않는다.
// PATH 앞에 가짜 aws·npm·zip·openssl을 두고, 호출 인자를 기록해 검증한다.
// 토큰 값은 시험에서 만든 가짜 문자열이다. 실제 토큰·계정·이메일은 이 파일에 없다.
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
const NAME = "ranikun-remote-harness-pilot";
const REGION = "ap-northeast-2";
const ROLE = `${NAME}-${REGION}-exec`;
const BUDGET_LOW = `${NAME}-${REGION}-budget-low`;
const BUDGET_HIGH = `${NAME}-${REGION}-budget-high`;
const ACCOUNT = "123456789012"; // 시험용 예시 계정 ID
const TOKEN = "TESTTOKEN-existing-0123456789abcdef";
const NEW_TOKEN = "TESTTOKEN-new-fedcba9876543210";
const EMAIL = "pilot-alert@example.invalid";
const KNOW_VALUE = "acme/docs-a,acme/docs-b"; // 시험용 가짜 owner/repo 목록
// RPL-459: deploy는 함수 Description에 src=<git HEAD>를 남기고 배포 후 그 값을 확인한다. 가짜 aws가 같은 값을 돌려준다.
const HEAD_SHA = spawnSync("git", ["-C", path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."), "rev-parse", "HEAD"], { encoding: "utf8" }).stdout.trim();

// 가짜 aws. 호출 줄을 기록하고, 상태는 $FAKE_STATE 아래 표식 파일로 흉내 낸다.
// 주의: 이 문자열은 JS 템플릿이므로 중괄호와 백틱을 쓰지 않는다.
const FAKE_AWS = `#!/usr/bin/env bash
S="$FAKE_STATE"
echo "CALL $*" >> "$FAKE_LOG"
for a in "$@"; do
  case "$a" in
    file://*)
      f=$(printf '%s' "$a" | sed 's|^file://||')
      if [ -f "$f" ]; then
        echo "FILE $(basename "$f") $(stat -c %a "$f")" >> "$FAKE_LOG"
        if grep -q REMOTE_HARNESS_PILOT_TOKEN "$f"; then echo ENV_HAS_TOKEN >> "$FAKE_LOG"; fi
        if grep -q OHMYAI_GITHUB_TOKEN "$f"; then echo ENV_HAS_GH_TOKEN >> "$FAKE_LOG"; fi
        if grep -q OHMYAI_KNOWLEDGE_PUBLIC_ALLOWLIST "$f"; then echo ENV_HAS_KNOW_ALLOWLIST >> "$FAKE_LOG"; fi
        if grep -q OH_MY_AI_BETA_MODE "$f"; then echo ENV_HAS_BETA >> "$FAKE_LOG"; fi
        if grep -q "mcp.example.invalid" "$f"; then echo ENV_HAS_MCPHOST >> "$FAKE_LOG"; fi
        for ok in OAUTH_MCP_AUTH OAUTH_RESOURCE_METADATA_URL OAUTH_TOKEN_TABLE OAUTH_ACCOUNT_STATUS_TABLE OAUTH_RESOURCE_ID; do
          if grep -q "\\"$ok\\"" "$f"; then echo "ENV_HAS_$ok" >> "$FAKE_LOG"; fi
        done
        if [ -n "$FAKE_KNOW_EXPECT" ] && grep -qF -- "$(printf '"OHMYAI_KNOWLEDGE_PUBLIC_ALLOWLIST":"%s"' "$FAKE_KNOW_EXPECT")" "$f"; then echo ENV_KNOW_EXACT >> "$FAKE_LOG"; fi
      fi ;;
  esac
done
REG=""
while [ "$1" = "--profile" ] || [ "$1" = "--region" ]; do
  if [ "$1" = "--region" ]; then REG="$2"; fi
  shift 2
done
SVC="$1"; SUB="$2"
fail() { echo "$1" >&2; exit 254; }
if [ -n "$FAKE_ERROR_ON" ] && [ "$SVC:$SUB" = "$FAKE_ERROR_ON" ]; then echo "$FAKE_ERROR_TEXT" >&2; exit 254; fi
if [ -n "$FAKE_FAIL_CMD" ] && [ "$SUB" = "$FAKE_FAIL_CMD" ]; then echo InjectedFailure >&2; exit 1; fi
SID=""; BN=""; prev=""
for a in "$@"; do
  if [ "$prev" = "--statement-id" ]; then SID="$a"; fi
  if [ "$prev" = "--budget-name" ]; then BN="$a"; fi
  prev="$a"
done
store_desc() {
  prev=""
  for a in "$@"; do if [ "$prev" = "--description" ]; then printf '%s' "$a" > "$S/desc"; fi; prev="$a"; done
}
fn_exists() {
  if [ -n "$FAKE_FN_REGION" ] && [ "$REG" != "$FAKE_FN_REGION" ]; then return 1; fi
  if [ -f "$S/fn_deleted" ]; then return 1; fi
  if [ "$FAKE_FN_EXISTS" = "1" ] || [ -f "$S/fn" ]; then return 0; fi
  return 1
}
if [ "$SVC" = sts ]; then echo "$FAKE_ACCOUNT"; exit 0; fi
case "$SVC" in
  iam)
    case "$SUB" in
      get-role)
        if [ ! -f "$S/role" ]; then fail NoSuchEntity; fi
        case "$*" in *Role.Arn*) echo "arn:aws:iam::123456789012:role/x" ;; esac ;;
      create-role) touch "$S/role" ;;
      list-role-tags)
        case "$*" in
          *aws:cloudformation:stack-name*) if [ -n "$FAKE_CFN_STACK" ]; then echo "$FAKE_CFN_STACK"; else echo None; fi ;;
          *ManagedBy*) echo "$FAKE_TAG_MANAGED" ;;
          *) echo "$FAKE_TAG_PROJECT" ;;
        esac ;;
      list-role-policies) if [ -f "$S/rolepolicy" ]; then echo logs-write; else echo None; fi ;;
      put-role-policy) touch "$S/rolepolicy" ;;
      delete-role-policy) rm -f "$S/rolepolicy" ;;
      delete-role) rm -f "$S/role" ;;
    esac ;;
  logs)
    case "$SUB" in
      describe-log-groups) if [ -f "$S/lg" ]; then echo "/aws/lambda/$NAME"; fi ;;
      create-log-group) touch "$S/lg" ;;
      delete-log-group) rm -f "$S/lg" ;;
      put-retention-policy) : ;;
      list-tags-for-resource)
        case "$*" in
          *tags.ManagedBy*) echo "$FAKE_TAG_MANAGED" ;;
          *) echo "$FAKE_TAG_PROJECT" ;;
        esac ;;
    esac ;;
  lambda)
    case "$SUB" in
      get-function-configuration)
        if ! fn_exists; then fail ResourceNotFoundException; fi
        case "$*" in
          *Environment.Variables.REMOTE_HARNESS_PILOT_TOKEN*) echo "$FAKE_TOKEN" ;;
          *Environment.Variables.REMOTE_HARNESS_ALLOWED_HOSTS*) echo "$FAKE_HOSTS" ;;
          *Environment.Variables.OHMYAI_GITHUB_TOKEN*) echo "$FAKE_GH_TOKEN" ;;
          *Environment.Variables.OHMYAI_KNOWLEDGE_PUBLIC_ALLOWLIST*) echo "$FAKE_KNOW" ;;
          *Environment.Variables.OH_MY_AI_BETA_MODE*) echo "$FAKE_BETA" ;;
          *Environment.Variables.OAUTH_MCP_AUTH*) echo "$FAKE_OAUTH_MCP_AUTH" ;;
          *Environment.Variables.OAUTH_RESOURCE_METADATA_URL*) echo "$FAKE_OAUTH_RESOURCE_METADATA_URL" ;;
          *Environment.Variables.OAUTH_TOKEN_TABLE*) echo "$FAKE_OAUTH_TOKEN_TABLE" ;;
          *Environment.Variables.OAUTH_ACCOUNT_STATUS_TABLE*) echo "$FAKE_OAUTH_ACCOUNT_STATUS_TABLE" ;;
          *Environment.Variables.OAUTH_RESOURCE_ID*) echo "$FAKE_OAUTH_RESOURCE_ID" ;;
          *FunctionArn*) echo "arn:aws:lambda:ap-northeast-2:123456789012:function:$NAME" ;;
          *Description*) if [ -f "$S/desc" ]; then cat "$S/desc"; else echo "$FAKE_DESC"; fi ;;
          *--query*) echo "Active Successful nodejs22.x arm64 256 10 src/lambda.handler" ;;
          *) echo '{"Environment":{"Variables":{"REMOTE_HARNESS_PILOT_TOKEN":"'"$FAKE_TOKEN"'"}}}' ;;
        esac ;;
      create-function)
        touch "$S/fn"; store_desc "$@"
        echo '{"Environment":{"Variables":{"REMOTE_HARNESS_PILOT_TOKEN":"'"$FAKE_NEW_TOKEN"'"}}}' ;;
      update-function-code|update-function-configuration)
        store_desc "$@"; echo '{"Environment":{"Variables":{"REMOTE_HARNESS_PILOT_TOKEN":"'"$FAKE_NEW_TOKEN"'"}}}' ;;
      list-tags)
        case "$*" in
          *Tags.ManagedBy*) echo "$FAKE_TAG_MANAGED" ;;
          *) echo "$FAKE_TAG_PROJECT" ;;
        esac ;;
      put-function-concurrency)
        for last in "$@"; do :; done
        echo "$last" > "$S/conc" ;;
      get-function-concurrency) if [ -f "$S/conc" ]; then cat "$S/conc"; elif fn_exists; then echo 2; else echo None; fi ;;
      wait) : ;;
      get-function-url-config)
        if [ ! -f "$S/url" ]; then fail ResourceNotFoundException; fi
        echo "https://abc123.lambda-url.ap-northeast-2.on.aws/" ;;
      create-function-url-config) touch "$S/url"; echo '{}' ;;
      delete-function-url-config) rm -f "$S/url" ;;
      add-permission)
        if [ -f "$S/perm-$SID" ]; then echo ResourceConflictException >&2; exit 254; fi
        touch "$S/perm-$SID" ;;
      remove-permission)
        if [ ! -f "$S/perm-$SID" ]; then fail ResourceNotFoundException; fi
        rm -f "$S/perm-$SID" ;;
      delete-function)
        if [ "$FAKE_NO_DELETE" != "1" ]; then touch "$S/fn_deleted"; fi ;;
    esac ;;
  budgets)
    case "$SUB" in
      describe-budget)
        if [ ! -f "$S/budget-$BN" ]; then fail NotFoundException; fi
        case "$*" in *CostFilters*) echo "$FAKE_BUDGET_FILTER" ;; esac ;;
      create-budget|update-budget) touch "$S/budget-$FAKE_BUDGET_NAME_LOW" "$S/budget-$FAKE_BUDGET_NAME_HIGH" ;;
      delete-budget) rm -f "$S/budget-$BN" ;;
    esac ;;
  *) echo "unknown service $SVC" >&2; exit 2 ;;
esac
exit 0
`;

const FAKE_NPM = `#!/usr/bin/env bash
echo "NPM $*" >> "$FAKE_LOG"
mkdir -p node_modules/@modelcontextprotocol/sdk
`;

// 출력 파일은 첫 번째 옵션이 아닌 인자다 (zip -qr -X <out> server scripts contracts).
// 묶인 파일 목록을 기록해 추적 파일 여부를 시험할 수 있게 한다.
const FAKE_ZIP = `#!/usr/bin/env bash
echo "ZIP $*" >> "$FAKE_LOG"
out=""
for a in "$@"; do
  case "$a" in -*) ;; *) if [ -z "$out" ]; then out="$a"; fi ;; esac
done
echo fake-zip > "$out"
find . -type f | sed 's|^\\./||' | while read -r f; do echo "ZIPFILE $f" >> "$FAKE_LOG"; done
`;

const FAKE_OPENSSL = `#!/usr/bin/env bash
echo "OPENSSL $*" >> "$FAKE_LOG"
echo "$FAKE_NEW_TOKEN"
`;

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lambda-pilot-test-"));
  const bin = path.join(dir, "bin");
  const state = path.join(dir, "state");
  fs.mkdirSync(bin);
  fs.mkdirSync(state);
  for (const [name, body] of [["aws", FAKE_AWS], ["npm", FAKE_NPM], ["zip", FAKE_ZIP], ["openssl", FAKE_OPENSSL]]) {
    fs.writeFileSync(path.join(bin, name), body, { mode: 0o755 });
  }
  return { dir, bin, state, log: path.join(dir, "calls.log") };
}

/** 상태 표식 파일을 만든다. 예: seed(ctx, ["fn", "role"]) */
function seed(ctx, marks) {
  for (const mark of marks) fs.writeFileSync(path.join(ctx.state, mark), "");
}

function run(ctx, args, { account = ACCOUNT, fnExists = 0, stdin = "", extraEnv = {}, script = SCRIPT, merge = false } = {}) {
  const env = {
    PATH: `${ctx.bin}:${process.env.PATH}`,
    HOME: ctx.dir,
    TMPDIR: ctx.dir,
    FAKE_LOG: ctx.log,
    FAKE_STATE: ctx.state,
    FAKE_ACCOUNT: account,
    FAKE_TOKEN: TOKEN,
    FAKE_NEW_TOKEN: NEW_TOKEN,
    FAKE_GH_TOKEN: "",
    FAKE_KNOW: "",
    FAKE_KNOW_EXPECT: KNOW_VALUE,
    FAKE_BETA: "",
    FAKE_OAUTH_MCP_AUTH: "",
    FAKE_OAUTH_RESOURCE_METADATA_URL: "",
    FAKE_OAUTH_TOKEN_TABLE: "",
    FAKE_OAUTH_ACCOUNT_STATUS_TABLE: "",
    FAKE_OAUTH_RESOURCE_ID: "",
    FAKE_HOSTS: "abc123.lambda-url.ap-northeast-2.on.aws",
    FAKE_FN_EXISTS: String(fnExists),
    FAKE_TAG_PROJECT: "remote-harness-pilot",
    FAKE_TAG_MANAGED: "script",
    FAKE_BUDGET_FILTER: "user:Project$remote-harness-pilot",
    FAKE_BUDGET_NAME_LOW: BUDGET_LOW,
    FAKE_BUDGET_NAME_HIGH: BUDGET_HIGH,
    FAKE_FN_REGION: "",
    FAKE_ERROR_ON: "",
    FAKE_ERROR_TEXT: "",
    FAKE_FAIL_CMD: "",
    FAKE_DESC: `src=${HEAD_SHA}`,
    FAKE_NO_DELETE: "0",
    FAKE_CFN_STACK: "",
    LAMBDA_PILOT_SKIP_SMOKE: "1",
    LAMBDA_PILOT_RETRY_SLEEP: "0",
    OHMYAI_KNOWLEDGE_PUBLIC_ALLOWLIST: KNOW_VALUE,
    ...extraEnv,
  };
  // merge: stdout·stderr를 한 스트림으로 합쳐 줄 순서를 검증한다.
  const result = merge
    ? spawnSync("bash", ["-c", 'bash "$0" "$@" 2>&1', script, ...args], { env, input: stdin, encoding: "utf8" })
    : spawnSync("bash", [script, ...args], { env, input: stdin, encoding: "utf8" });
  const calls = fs.existsSync(ctx.log) ? fs.readFileSync(ctx.log, "utf8") : "";
  return { status: result.status, stdout: result.stdout, stderr: result.stderr, calls };
}

const deleteCalls = /CALL .* (delete-function|delete-role|delete-log-group|delete-budget|delete-function-url-config|remove-permission)/;

function stateFile(ctx, mark) {
  return path.join(ctx.state, mark);
}

test("계정이 다르면 중단하고 변경 호출을 하지 않는다", () => {
  const ctx = setup();
  const r = run(ctx, ["stop", "--account", ACCOUNT], { account: "999999999999", fnExists: 1 });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /계정이 기대값과 다릅니다/);
  assert.doesNotMatch(r.calls, /put-function-concurrency/);
});

test("stop은 동시 실행을 0으로, resume은 2로 바꾸고 값을 다시 확인한다", () => {
  const ctx = setup();
  const stop = run(ctx, ["stop", "--account", ACCOUNT], { fnExists: 1 });
  assert.equal(stop.status, 0, stop.stderr);
  assert.match(stop.calls, /put-function-concurrency .*--reserved-concurrent-executions 0/);
  assert.equal(fs.readFileSync(stateFile(ctx, "conc"), "utf8").trim(), "0");
  const resume = run(ctx, ["resume", "--account", ACCOUNT], { fnExists: 1 });
  assert.equal(resume.status, 0, resume.stderr);
  assert.equal(fs.readFileSync(stateFile(ctx, "conc"), "utf8").trim(), "2");
});

test("destroy는 확인 문구 없이 실행되지 않고, --yes면 함수를 지운 뒤 역할을 지운다", () => {
  const ctx = setup();
  seed(ctx, ["role", "lg", "rolepolicy", `budget-${BUDGET_LOW}`, `budget-${BUDGET_HIGH}`]);
  const refused = run(ctx, ["destroy", "--account", ACCOUNT], { fnExists: 1, stdin: "" });
  assert.notEqual(refused.status, 0);
  assert.doesNotMatch(refused.calls, /delete-function|delete-role|delete-log-group|delete-budget/);
  const yes = run(ctx, ["destroy", "--account", ACCOUNT, "--yes"], { fnExists: 1 });
  assert.equal(yes.status, 0, yes.stderr);
  const fnAt = yes.calls.indexOf("lambda delete-function");
  const roleAt = yes.calls.indexOf("iam delete-role --");
  assert.ok(fnAt >= 0 && roleAt > fnAt, "함수 삭제 확인 뒤에 역할을 지운다");
  assert.match(yes.stderr, /함수 삭제 확인/);
});

test("Budgets 이메일이 없으면 Budgets 단계를 건너뛰고 경고한다", () => {
  const ctx = setup();
  const r = run(ctx, ["deploy", "--account", ACCOUNT]);
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.calls, /budgets /);
  assert.match(r.stderr, /경고: --budget-email이 없어/);
});

test("새 배포: 토큰은 stdout·stderr·호출 인자 어디에도 나오지 않고, 환경 파일은 600으로 쓰인다", () => {
  const ctx = setup();
  const r = run(ctx, ["deploy", "--account", ACCOUNT, "--budget-email", EMAIL]);
  assert.equal(r.status, 0, r.stderr);
  for (const text of [r.stdout, r.stderr, r.calls]) {
    assert.equal(text.includes(NEW_TOKEN), false);
    assert.equal(text.includes(TOKEN), false);
  }
  assert.match(r.calls, /FILE env\.json 600/);
  assert.match(r.calls, /ENV_HAS_TOKEN/);
  assert.doesNotMatch(r.stdout + r.stderr, new RegExp(EMAIL));
  assert.match(r.calls, /--region us-east-1 budgets create-budget/);
  assert.match(r.calls, /FILE notif-.*\.json 600/);
});

test("재배포: 함수가 있으면 create 대신 update를 쓰고 기존 토큰을 유지한다", () => {
  const ctx = setup();
  const r = run(ctx, ["deploy", "--account", ACCOUNT], { fnExists: 1 });
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.calls, /lambda create-function /);
  assert.match(r.calls, /update-function-code/);
  assert.doesNotMatch(r.calls, /OPENSSL/);
  assert.match(r.calls, /ENV_HAS_TOKEN/);
  for (const text of [r.stdout, r.stderr, r.calls]) {
    assert.equal(text.includes(TOKEN), false);
  }
});

// ---- GitHub 읽기 토큰(OHMYAI_GITHUB_TOKEN): 실행 환경 > 기존 함수 값 > 없음. 값은 어디에도 나오지 않는다 ----
const GH_VALUE = "github_pat_TESTGH0123456789abcdef";

test("GH1: 실행 환경에 OHMYAI_GITHUB_TOKEN이 있으면 함수 환경변수에 넣고 값은 출력하지 않는다", () => {
  const ctx = setup();
  const r = run(ctx, ["deploy", "--account", ACCOUNT], { fnExists: 1, extraEnv: { OHMYAI_GITHUB_TOKEN: GH_VALUE } });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.calls, /ENV_HAS_GH_TOKEN/);
  for (const text of [r.stdout, r.stderr, r.calls]) assert.equal(text.includes(GH_VALUE), false);
});

test("GH2: 실행 환경에 값이 없으면 함수에 이미 있는 값을 유지한다", () => {
  const ctx = setup();
  const r = run(ctx, ["deploy", "--account", ACCOUNT], { fnExists: 1, extraEnv: { FAKE_GH_TOKEN: GH_VALUE } });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.calls, /ENV_HAS_GH_TOKEN/);
  for (const text of [r.stdout, r.stderr, r.calls]) assert.equal(text.includes(GH_VALUE), false);
});

test("GH3: 둘 다 없으면 키를 넣지 않고 비인증으로 배포한다", () => {
  const ctx = setup();
  const r = run(ctx, ["deploy", "--account", ACCOUNT], { fnExists: 1 });
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.calls, /ENV_HAS_GH_TOKEN/);
  assert.match(r.stderr, /비인증으로 동작/);
});

test("GH4: 형식이 잘못된 값은 AWS를 바꾸기 전에 중단하고 값을 출력하지 않는다", () => {
  const ctx = setup();
  const bad = "bad value;$(id)";
  const r = run(ctx, ["deploy", "--account", ACCOUNT], { fnExists: 1, extraEnv: { OHMYAI_GITHUB_TOKEN: bad } });
  assert.notEqual(r.status, 0);
  assert.doesNotMatch(r.calls, /create-function|update-function-code|update-function-configuration/);
  for (const text of [r.stdout, r.stderr, r.calls]) assert.equal(text.includes(bad), false);
});

test("fetch-token은 stdout에 쓰지 않고 600 파일에 토큰을 쓴다", () => {
  const ctx = setup();
  const tokenFile = path.join(ctx.dir, "cfg", "pilot-token");
  const r = run(ctx, ["fetch-token", "--account", ACCOUNT, "--token-file", tokenFile], { fnExists: 1 });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, "");
  assert.equal(r.stderr.includes(TOKEN), false);
  assert.equal(fs.readFileSync(tokenFile, "utf8"), TOKEN);
  assert.equal(fs.statSync(tokenFile).mode & 0o777, 0o600);
});

test("배포 중간 실패 시 이번 실행에서 만든 리소스 목록을 보여주고 토큰은 노출하지 않는다", () => {
  const ctx = setup();
  const r = run(ctx, ["deploy", "--account", ACCOUNT], { extraEnv: { FAKE_FAIL_CMD: "put-function-concurrency" } });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /이번 실행에서 만든 리소스/);
  assert.match(r.stderr, /Lambda 함수/);
  assert.equal(r.stderr.includes(NEW_TOKEN), false);
});

test("잘못된 Budgets 이메일이면 AWS를 한 번도 부르지 않고 시작 직후 중단한다", () => {
  const ctx = setup();
  const r = run(ctx, ["deploy", "--account", ACCOUNT, "--budget-email", "a b@x.invalid"]);
  assert.notEqual(r.status, 0);
  assert.equal(r.calls, "");
});

test("스크립트에 xtrace(set -x)가 없다", () => {
  const text = fs.readFileSync(SCRIPT, "utf8");
  assert.doesNotMatch(text, /^\s*set -[a-z]*x/m);
  assert.doesNotMatch(text, /xtrace/);
});

// ---- F1: 찾을 수 없음과 그 밖의 오류 구분, 리전 확인 ----

test("F1 FAIL→PASS: 권한 오류(AccessDenied)면 destroy가 중단하고 역할·로그·Budgets를 건드리지 않는다", () => {
  const ctx = setup();
  seed(ctx, ["role", "lg", "rolepolicy", `budget-${BUDGET_LOW}`, `budget-${BUDGET_HIGH}`]);
  const r = run(ctx, ["destroy", "--account", ACCOUNT, "--yes"], {
    fnExists: 1,
    extraEnv: { FAKE_ERROR_ON: "lambda:get-function-configuration", FAKE_ERROR_TEXT: "AccessDeniedException: not authorized" },
  });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /찾을 수 없음이 아닌 오류/);
  assert.doesNotMatch(r.calls, deleteCalls);
});

test("F1 FAIL→PASS: 다른 리전이면(함수 없음) destroy가 0이 아닌 값으로 끝나고 역할·Budgets를 지우지 않는다", () => {
  const ctx = setup();
  seed(ctx, ["role", "lg", `budget-${BUDGET_LOW}`]);
  const r = run(ctx, ["destroy", "--account", ACCOUNT, "--yes"], {
    fnExists: 1,
    extraEnv: { FAKE_FN_REGION: "us-east-1" },
  });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /리전을 확인하세요/);
  assert.doesNotMatch(r.calls, deleteCalls);
});

test("F1 FAIL→PASS: 함수 삭제 뒤에도 보이면 역할·로그 그룹·Budgets를 지우지 않는다", () => {
  const ctx = setup();
  seed(ctx, ["role", "lg", `budget-${BUDGET_LOW}`]);
  const r = run(ctx, ["destroy", "--account", ACCOUNT, "--yes"], {
    fnExists: 1,
    extraEnv: { FAKE_NO_DELETE: "1" },
  });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /함수 삭제 후에도 남아 있습니다/);
  assert.doesNotMatch(r.calls, /delete-role|delete-log-group|delete-budget/);
});

test("F1: delete-url도 함수가 없는 리전이면 0이 아닌 값으로 끝나고 아무것도 지우지 않는다", () => {
  const ctx = setup();
  seed(ctx, ["url"]);
  const r = run(ctx, ["delete-url", "--account", ACCOUNT], { fnExists: 1, extraEnv: { FAKE_FN_REGION: "us-east-1" } });
  assert.notEqual(r.status, 0);
  assert.doesNotMatch(r.calls, deleteCalls);
});

// ---- F2: 소유 태그와 필터 확인 ----

test("F2 FAIL→PASS: 함수 소유 태그가 다르면 deploy가 update·역할 생성 전에 중단한다", () => {
  const ctx = setup();
  const r = run(ctx, ["deploy", "--account", ACCOUNT], {
    fnExists: 1,
    extraEnv: { FAKE_TAG_PROJECT: "someone-else" },
  });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /건드리지 않았습니다/);
  assert.doesNotMatch(r.calls, /update-function-code|update-function-configuration|create-role|put-role-policy|create-function/);
});

test("F2 FAIL→PASS: 함수 소유 태그가 다르면 destroy가 아무것도 지우지 않는다", () => {
  const ctx = setup();
  seed(ctx, ["role", "lg"]);
  const r = run(ctx, ["destroy", "--account", ACCOUNT, "--yes"], {
    fnExists: 1,
    extraEnv: { FAKE_TAG_MANAGED: "manual" },
  });
  assert.notEqual(r.status, 0);
  assert.doesNotMatch(r.calls, deleteCalls);
});

test("F2 FAIL→PASS: 역할 소유 태그가 없으면 deploy가 역할 정책을 덮어쓰지 않는다", () => {
  const ctx = setup();
  seed(ctx, ["role"]);
  const r = run(ctx, ["deploy", "--account", ACCOUNT], { fnExists: 0, extraEnv: { FAKE_TAG_PROJECT: "" } });
  assert.notEqual(r.status, 0);
  assert.doesNotMatch(r.calls, /put-role-policy|create-function /);
});

test("F2 FAIL→PASS: Budgets 필터가 다르면 deploy가 update·create를 호출하지 않는다", () => {
  const ctx = setup();
  seed(ctx, [`budget-${BUDGET_LOW}`, `budget-${BUDGET_HIGH}`]);
  const r = run(ctx, ["deploy", "--account", ACCOUNT, "--budget-email", EMAIL], {
    extraEnv: { FAKE_BUDGET_FILTER: "user:Project$someone-else" },
  });
  assert.notEqual(r.status, 0);
  assert.doesNotMatch(r.calls, /update-budget|create-budget/);
});

test("F2 FAIL→PASS: Budgets 필터가 다르면 destroy가 Budgets를 지우지 않는다", () => {
  const ctx = setup();
  seed(ctx, ["role", `budget-${BUDGET_LOW}`]);
  const r = run(ctx, ["destroy", "--account", ACCOUNT, "--yes"], {
    fnExists: 1,
    extraEnv: { FAKE_BUDGET_FILTER: "user:Project$someone-else" },
  });
  assert.notEqual(r.status, 0);
  assert.doesNotMatch(r.calls, /delete-budget|delete-role|delete-function /);
});

// ---- M1: 조회 오류를 삼키지 않는다 ----

test("M1 FAIL→PASS: status에서 환경변수 조회가 실패하면 '없음'이 아니라 오류로 끝난다", () => {
  const ctx = setup();
  const r = run(ctx, ["status", "--account", ACCOUNT], {
    fnExists: 1,
    extraEnv: { FAKE_ERROR_ON: "lambda:get-function-configuration", FAKE_ERROR_TEXT: "ThrottlingException: rate exceeded" },
  });
  assert.notEqual(r.status, 0);
  assert.doesNotMatch(r.stdout + r.stderr, /함수: 없음/);
});

// ---- M2: 공개 호출 권한 2개 ----

test("M2: 배포는 공개 권한 2개(URL 호출, --invoked-via-function-url)를 추가하고, delete-url과 destroy는 둘 다 지운다", () => {
  const ctx = setup();
  const deployed = run(ctx, ["deploy", "--account", ACCOUNT]);
  assert.equal(deployed.status, 0, deployed.stderr);
  assert.match(deployed.calls, /add-permission .*--statement-id pilot-public-url .*--function-url-auth-type NONE/);
  assert.match(deployed.calls, /add-permission .*--statement-id pilot-invoke-via-url .*--invoked-via-function-url/);

  seed(ctx, ["url", "perm-pilot-public-url", "perm-pilot-invoke-via-url", "fn"]);
  const urlOnly = run(ctx, ["delete-url", "--account", ACCOUNT], { fnExists: 1 });
  assert.equal(urlOnly.status, 0, urlOnly.stderr);
  assert.match(urlOnly.calls, /remove-permission .*--statement-id pilot-public-url/);
  assert.match(urlOnly.calls, /remove-permission .*--statement-id pilot-invoke-via-url/);
  assert.equal(fs.existsSync(stateFile(ctx, "perm-pilot-invoke-via-url")), false);
});

test("N1 FAIL→PASS: 로그 그룹 조회가 권한 오류로 실패하면 destroy가 '없음'으로 넘기지 않고 아무것도 지우지 않는다", () => {
  const ctx = setup();
  seed(ctx, ["role", "rolepolicy", "lg", "url", `budget-${BUDGET_LOW}`, `budget-${BUDGET_HIGH}`]);
  const r = run(ctx, ["destroy", "--account", ACCOUNT, "--yes"], {
    fnExists: 1,
    extraEnv: { FAKE_ERROR_ON: "logs:describe-log-groups", FAKE_ERROR_TEXT: "AccessDeniedException: not authorized" },
  });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /찾을 수 없음이 아닌 오류/);
  assert.doesNotMatch(r.calls, deleteCalls);
});

test("N1 FAIL→PASS: 로그 그룹 조회가 권한 오류로 실패하면 deploy가 역할·함수를 만들거나 바꾸지 않고 중단한다", () => {
  const ctx = setup();
  const r = run(ctx, ["deploy", "--account", ACCOUNT], {
    fnExists: 0,
    extraEnv: { FAKE_ERROR_ON: "logs:describe-log-groups", FAKE_ERROR_TEXT: "AccessDeniedException: not authorized" },
  });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /찾을 수 없음이 아닌 오류/);
  assert.doesNotMatch(r.calls, /CALL .* (create-function|update-function-code|create-role|put-role-policy|create-log-group|create-budget|update-budget|add-permission|create-function-url-config)/);
});

// ---- M3·M5: 패키지는 HEAD의 추적 파일만, 커밋되지 않은 입력이면 배포하지 않는다 ----

// 픽스처가 복사·추적할 패키지 경로는 스크립트의 PACKAGE_PATHS에서 읽는다(목록을 두 곳에 두면 다시 어긋난다).
const PACKAGE_PATHS = (() => {
  const m = /PACKAGE_PATHS=\(([\s\S]*?)\)/.exec(fs.readFileSync(SCRIPT, "utf8"));
  assert.ok(m, "PACKAGE_PATHS 를 스크립트에서 읽지 못했다");
  return m[1].replace(/\\\n/g, " ").split(/\s+/).filter(Boolean);
})();

test("M5: 패키지 입력에 추적되지 않은 파일이 있으면 배포하지 않고, 정상일 때 묶인 파일은 전부 추적 파일이다", () => {
  const ctx = setup();
  const repo = path.join(ctx.dir, "repo");
  fs.mkdirSync(path.join(repo, "server", "deploy"), { recursive: true });
  for (const rel of PACKAGE_PATHS) {
    const src = path.join(ROOT, rel);
    const dst = path.join(repo, rel);
    if (fs.statSync(src).isDirectory()) {
      fs.cpSync(src, dst, { recursive: true });
    } else {
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(src, dst);
    }
  }
  const repoScript = path.join(repo, "server", "deploy", "lambda-pilot.sh");
  fs.copyFileSync(SCRIPT, repoScript);

  // 훅이 돌지 않도록 plumbing 명령으로 커밋을 만든다.
  const git = (args, input) => spawnSync("git", args, { cwd: repo, encoding: "utf8", input });
  const env = { GIT_AUTHOR_NAME: "fixture", GIT_AUTHOR_EMAIL: "fixture@example.invalid", GIT_COMMITTER_NAME: "fixture", GIT_COMMITTER_EMAIL: "fixture@example.invalid" };
  const commitAll = () => {
    spawnSync("git", ["init", "-q"], { cwd: repo });
    spawnSync("git", ["add", "-A", "--", ...PACKAGE_PATHS], { cwd: repo });
    const tree = spawnSync("git", ["write-tree"], { cwd: repo, encoding: "utf8" }).stdout.trim();
    const commit = spawnSync("git", ["commit-tree", "-m", "fixture", tree], { cwd: repo, encoding: "utf8", env: { ...process.env, ...env } }).stdout.trim();
    spawnSync("git", ["update-ref", "HEAD", commit], { cwd: repo });
  };
  commitAll();
  assert.equal(git(["status", "--porcelain", "--", ...PACKAGE_PATHS]).stdout, "");

  // 추적되지 않은 파일이 있으면 배포하지 않는다.
  fs.writeFileSync(path.join(repo, "server", "src", "stray-untracked.mjs"), "export {};\n");
  const dirty = run(ctx, ["deploy", "--account", ACCOUNT], { script: repoScript });
  assert.notEqual(dirty.status, 0);
  assert.match(dirty.stderr, /커밋되지 않은 변경이나 추적되지 않은 파일/);
  assert.doesNotMatch(dirty.calls, /create-function|update-function-code/);

  // 깨끗하면 배포하고, 패키지에 묶인 파일은 전부 추적 파일이다.
  fs.rmSync(path.join(repo, "server", "src", "stray-untracked.mjs"));
  const clean = run(ctx, ["deploy", "--account", ACCOUNT], { script: repoScript });
  assert.equal(clean.status, 0, clean.stderr);
  const tracked = new Set(git(["ls-files"]).stdout.split("\n").filter(Boolean));
  const zipped = clean.calls
    .split("\n")
    .filter(line => line.startsWith("ZIPFILE "))
    .map(line => line.slice("ZIPFILE ".length))
    .filter(name => !name.startsWith("server/node_modules/"));
  assert.ok(zipped.length > 0, "패키지 목록을 읽었다");
  const untracked = zipped.filter(name => !tracked.has(name));
  assert.deepEqual(untracked, [], "추적되지 않은 파일이 패키지에 없다");
  assert.equal(zipped.some(name => name.includes("stray-untracked")), false);
});

const iamWrite = /CALL .* iam (create-role|tag-role|put-role-policy|update-assume-role-policy|attach-role-policy)/;

test("R1 FAIL→PASS: --skip-role-write 배포는 IAM 쓰기 호출을 하지 않는다 (역할이 있고 소유일 때)", () => {
  const ctx = setup();
  seed(ctx, ["role"]);
  const r = run(ctx, ["deploy", "--account", ACCOUNT, "--skip-role-write"], { fnExists: 0 });
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.calls, iamWrite);
  assert.match(r.calls, /create-function /);
});

test("R2 FAIL→PASS: --skip-role-write인데 역할이 없으면 변경 호출 0건으로 중단한다", () => {
  const ctx = setup();
  const r = run(ctx, ["deploy", "--account", ACCOUNT, "--skip-role-write"], { fnExists: 0 });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /실행 역할 .* 없습니다/);
  assert.doesNotMatch(r.calls, iamWrite);
  assert.doesNotMatch(r.calls, /CALL .* (create-function|update-function-code|update-function-configuration|put-function-concurrency|create-log-group|put-retention-policy|create-function-url-config|add-permission) /);
});

test("R3 FAIL→PASS: --skip-role-write인데 역할 소유 태그가 다르면 변경 호출 0건으로 중단한다", () => {
  const ctx = setup();
  seed(ctx, ["role"]);
  const r = run(ctx, ["deploy", "--account", ACCOUNT, "--skip-role-write"], { fnExists: 0, extraEnv: { FAKE_TAG_PROJECT: "" } });
  assert.notEqual(r.status, 0);
  assert.doesNotMatch(r.calls, iamWrite);
  assert.doesNotMatch(r.calls, /CALL .* (create-function|put-function-concurrency|create-log-group) /);
});

test("R4: 옵션이 없으면 기존처럼 역할을 만들고 정책을 쓴다 (기본 동작 유지)", () => {
  const ctx = setup();
  const r = run(ctx, ["deploy", "--account", ACCOUNT], { fnExists: 0 });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.calls, /iam create-role /);
  assert.match(r.calls, /iam put-role-policy /);
});

test("R5 FAIL→PASS: destroy는 CloudFormation이 관리하는 역할을 지우지 않고 안내한다", () => {
  const ctx = setup();
  seed(ctx, ["role", "lg", "rolepolicy"]);
  const r = run(ctx, ["destroy", "--account", ACCOUNT, "--yes"], { fnExists: 1, extraEnv: { FAKE_CFN_STACK: "pilot-oidc" } });
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.calls, /iam (delete-role|delete-role-policy)/);
  assert.match(r.calls, /lambda delete-function /);
  assert.match(r.stderr, /CloudFormation 스택 pilot-oidc/);
  assert.ok(fs.existsSync(stateFile(ctx, "role")));
});

// ---- RPL-372: 공개 Actions 로그에 Function URL 호스트가 먼저 찍히지 않게 한다 ----

const URL_HOST_FAKE = "abc123.lambda-url.ap-northeast-2.on.aws";
const MASK_LINE = `::add-mask::${URL_HOST_FAKE}`;

function assertMaskedBeforeHost(output) {
  const lines = output.split("\n");
  const maskAt = lines.indexOf(MASK_LINE);
  assert.notEqual(maskAt, -1, "mask 줄이 없다");
  const firstHostAt = lines.findIndex((l) => l.includes(URL_HOST_FAKE) && !l.startsWith("::add-mask::"));
  assert.notEqual(firstHostAt, -1, "호스트 출력이 없어 순서를 검증할 수 없다");
  assert.ok(maskAt < firstHostAt, `mask(${maskAt})가 첫 호스트 출력(${firstHostAt})보다 먼저여야 한다`);
}

test("RPL-372 FAIL→PASS: GITHUB_ACTIONS=true면 deploy가 호스트 출력 전에 ::add-mask::를 stdout으로 낸다", () => {
  const ctx = setup();
  const r = run(ctx, ["deploy", "--account", ACCOUNT, "--budget-email", EMAIL], { merge: true, extraEnv: { GITHUB_ACTIONS: "true" } });
  assert.equal(r.status, 0, r.stdout);
  assertMaskedBeforeHost(r.stdout);
  const split = run(setup(), ["deploy", "--account", ACCOUNT, "--budget-email", EMAIL], { extraEnv: { GITHUB_ACTIONS: "true" } });
  assert.ok(split.stdout.split("\n").includes(MASK_LINE), "mask 줄은 stdout에 있어야 한다");
  assert.doesNotMatch(split.stdout.replace(MASK_LINE, ""), /\S/, "stdout에는 mask 줄만 있어야 한다");
});

test("RPL-372 FAIL→PASS: GITHUB_ACTIONS=true면 status가 호스트 출력 전에 ::add-mask::를 stdout으로 낸다", () => {
  const ctx = setup();
  seed(ctx, ["url"]);
  const r = run(ctx, ["status", "--account", ACCOUNT], { fnExists: 1, merge: true, extraEnv: { GITHUB_ACTIONS: "true" } });
  assert.equal(r.status, 0, r.stdout);
  assertMaskedBeforeHost(r.stdout);
});

test("RPL-372: GITHUB_ACTIONS가 없으면 mask 줄을 내지 않는다", () => {
  const ctx = setup();
  const d = run(ctx, ["deploy", "--account", ACCOUNT, "--budget-email", EMAIL], { merge: true });
  assert.equal(d.status, 0, d.stdout);
  assert.doesNotMatch(d.stdout, /::add-mask::/);
  const ctx2 = setup();
  seed(ctx2, ["url"]);
  const s = run(ctx2, ["status", "--account", ACCOUNT], { fnExists: 1, merge: true });
  assert.doesNotMatch(s.stdout, /::add-mask::/);
});

// ---- RPL-357: 공개 베타 설정 두 개(OHMYAI_KNOWLEDGE_PUBLIC_ALLOWLIST, OH_MY_AI_BETA_MODE)가 배포마다 사라지지 않게 한다.
// 허용 목록이 비면(입력도 기존 값도 없으면) 배포를 AWS 쓰기 전에 막는다. ALLOW_EMPTY_KNOWLEDGE_ALLOWLIST=1일 때만 빈 목록으로 진행한다.
const WRITE_CALL = /CALL .* (create-|update-|put-|delete-|add-permission|remove-permission)/;

test("RPL-357 K1 FAIL→PASS: 실행 환경의 허용 목록을 함수 환경변수에 넣고, 로그에는 개수만 남긴다", () => {
  const ctx = setup();
  const r = run(ctx, ["deploy", "--account", ACCOUNT], { fnExists: 1, extraEnv: { OHMYAI_KNOWLEDGE_PUBLIC_ALLOWLIST: KNOW_VALUE } });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.calls, /ENV_HAS_KNOW_ALLOWLIST/);
  assert.match(r.calls, /ENV_KNOW_EXACT/);
  assert.match(r.stderr, /레포 2개/);
  for (const text of [r.stdout, r.stderr, r.calls]) assert.equal(text.includes(KNOW_VALUE), false);
});

test("RPL-357 K2 FAIL→PASS: 실행 환경 값이 비어 있으면 함수에 이미 있는 허용 목록을 유지한다 (배포마다 사라지지 않게)", () => {
  const ctx = setup();
  const r = run(ctx, ["deploy", "--account", ACCOUNT], {
    fnExists: 1,
    extraEnv: { OHMYAI_KNOWLEDGE_PUBLIC_ALLOWLIST: "", FAKE_KNOW: "acme/kept-a,acme/kept-b", FAKE_KNOW_EXPECT: "acme/kept-a,acme/kept-b" },
  });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.calls, /ENV_KNOW_EXACT/);
  assert.equal(r.stdout.includes("acme/kept"), false);
  assert.equal(r.stderr.includes("acme/kept"), false);
});

test("RPL-357 K3 FAIL→PASS: 입력도 기존 값도 없으면 배포를 AWS 쓰기 전에 중단한다 (빈 허용 목록 회귀 방지)", () => {
  const ctx = setup();
  const r = run(ctx, ["deploy", "--account", ACCOUNT], { fnExists: 0, extraEnv: { OHMYAI_KNOWLEDGE_PUBLIC_ALLOWLIST: "" } });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /OHMYAI_KNOWLEDGE_PUBLIC_ALLOWLIST가 비어 있습니다/);
  assert.match(r.stderr, /ALLOW_EMPTY_KNOWLEDGE_ALLOWLIST=1/);
  assert.doesNotMatch(r.calls, WRITE_CALL);
});

test("RPL-357 K4 FAIL→PASS: 기존 함수에 허용 목록이 없어도 입력이 비면 같은 이유로 중단하고 쓰기 호출이 없다", () => {
  const ctx = setup();
  const r = run(ctx, ["deploy", "--account", ACCOUNT], { fnExists: 1, extraEnv: { OHMYAI_KNOWLEDGE_PUBLIC_ALLOWLIST: "", FAKE_KNOW: "" } });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /OHMYAI_KNOWLEDGE_PUBLIC_ALLOWLIST가 비어 있습니다/);
  assert.doesNotMatch(r.calls, WRITE_CALL);
});

test("RPL-357 K5: ALLOW_EMPTY_KNOWLEDGE_ALLOWLIST=1이면 빈 목록으로 배포를 진행하고 경고를 남긴다", () => {
  const ctx = setup();
  const r = run(ctx, ["deploy", "--account", ACCOUNT], {
    fnExists: 0,
    extraEnv: { OHMYAI_KNOWLEDGE_PUBLIC_ALLOWLIST: "", ALLOW_EMPTY_KNOWLEDGE_ALLOWLIST: "1" },
  });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /경고/);
  assert.doesNotMatch(r.calls, /ENV_HAS_KNOW_ALLOWLIST/);
});

test("RPL-357 K6: 형식이 잘못된 허용 목록은 AWS를 바꾸기 전에 중단하고 값을 출력하지 않는다", () => {
  const ctx = setup();
  const bad = "acme/docs-a;$(id)";
  const r = run(ctx, ["deploy", "--account", ACCOUNT], { fnExists: 1, extraEnv: { OHMYAI_KNOWLEDGE_PUBLIC_ALLOWLIST: bad } });
  assert.notEqual(r.status, 0);
  assert.doesNotMatch(r.calls, WRITE_CALL);
  for (const text of [r.stdout, r.stderr, r.calls]) assert.equal(text.includes(bad), false);
});

test("RPL-357 B1 FAIL→PASS: OH_MY_AI_BETA_MODE 실행 환경 값을 함수 환경변수에 넣는다", () => {
  const ctx = setup();
  const r = run(ctx, ["deploy", "--account", ACCOUNT], { fnExists: 1, extraEnv: { OH_MY_AI_BETA_MODE: "1" } });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.calls, /ENV_HAS_BETA/);
});

test("RPL-357 B2 FAIL→PASS: 실행 환경에 Beta 값이 없으면 함수에 이미 있는 Beta 값을 유지한다", () => {
  const ctx = setup();
  const r = run(ctx, ["deploy", "--account", ACCOUNT], { fnExists: 1, extraEnv: { FAKE_BETA: "true" } });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.calls, /ENV_HAS_BETA/);
  assert.equal(r.stdout.includes("true"), false);
});

test("RPL-357 B3: Beta 값이 없으면 키를 넣지 않는다 (기본 꺼짐)", () => {
  const ctx = setup();
  const r = run(ctx, ["deploy", "--account", ACCOUNT], { fnExists: 1 });
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.calls, /ENV_HAS_BETA/);
});

test("RPL-357 B4: Beta 값에 셸 문자가 있으면 AWS를 바꾸기 전에 중단한다", () => {
  const ctx = setup();
  const r = run(ctx, ["deploy", "--account", ACCOUNT], { fnExists: 1, extraEnv: { OH_MY_AI_BETA_MODE: "1;$(id)" } });
  assert.notEqual(r.status, 0);
  assert.doesNotMatch(r.calls, WRITE_CALL);
});

test("RPL-357 K7 FAIL→PASS: 허용 목록의 쉼표 뒤 공백은 정규화해서 그대로 넣는다 (\"a/b, c/d\" → \"a/b,c/d\")", () => {
  const ctx = setup();
  const r = run(ctx, ["deploy", "--account", ACCOUNT], {
    fnExists: 1,
    extraEnv: { OHMYAI_KNOWLEDGE_PUBLIC_ALLOWLIST: "acme/docs-a, acme/docs-b", FAKE_KNOW_EXPECT: KNOW_VALUE },
  });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.calls, /ENV_KNOW_EXACT/);
  assert.match(r.stderr, /레포 2개/);
});

// ---- RPL-545: MCP OAuth 설정 5개가 재배포로 사라지지 않게 한다. 값은 시험용 가짜다. ----
const OAUTH_IN = {
  OAUTH_MCP_AUTH: "on",
  OAUTH_RESOURCE_METADATA_URL: "https://oauth.example.invalid/.well-known/oauth-protected-resource",
  OAUTH_RESOURCE_ID: "https://mcp.example.invalid",
  OAUTH_TOKEN_TABLE: "test-token-table-zzz",
  OAUTH_ACCOUNT_STATUS_TABLE: "test-status-table-zzz",
};
const OAUTH_FAKE = Object.fromEntries(Object.entries(OAUTH_IN).map(([k, v]) => [`FAKE_${k}`, v]));
const MCP_HOST = "mcp.example.invalid";
const OAUTH_KEY_LIST = Object.keys(OAUTH_IN);
const noLeak = r => {
  for (const v of Object.values(OAUTH_IN).filter(x => x !== "on")) {
    for (const t of [r.stdout, r.stderr, r.calls]) assert.equal(t.includes(v), false, "OAuth 값이 출력에 있다");
  }
};

test("RPL-545 O1: OAuth 입력도 기존 값도 없으면 OAUTH 키를 넣지 않는다(기존 동작)", () => {
  const ctx = setup();
  const r = run(ctx, ["deploy", "--account", ACCOUNT], { fnExists: 1 });
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.calls, /ENV_HAS_OAUTH/);
});

test("RPL-545 O2: OAuth 입력이 있으면 5개 키를 함수 환경변수에 넣고 값은 출력하지 않는다", () => {
  const ctx = setup();
  const r = run(ctx, ["deploy", "--account", ACCOUNT], { fnExists: 1, extraEnv: { ...OAUTH_IN, ...OAUTH_FAKE, MCP_EXTRA_ALLOWED_HOSTS: MCP_HOST } });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.calls, /ENV_HAS_MCPHOST/);
  for (const k of OAUTH_KEY_LIST) assert.match(r.calls, new RegExp(`ENV_HAS_${k}\\b`));
  assert.match(r.stderr, /배포 뒤 키 5개 존재 확인/);
  noLeak(r);
});

test("RPL-545 O3: 입력 없이 재배포해도 함수에 있던 OAuth 5개를 유지한다", () => {
  const ctx = setup();
  const r = run(ctx, ["deploy", "--account", ACCOUNT], { fnExists: 1, extraEnv: { ...OAUTH_FAKE, FAKE_HOSTS: `${URL_HOST_FAKE},${MCP_HOST}` } });
  assert.equal(r.status, 0, r.stderr);
  for (const k of OAUTH_KEY_LIST) assert.match(r.calls, new RegExp(`ENV_HAS_${k}\\b`));
  noLeak(r);
});

test("RPL-545 O4: 켠 상태에서 필수 값이 비거나 형식이 틀리면 AWS 쓰기 전에 실패한다", () => {
  const bad = [
    { OAUTH_RESOURCE_METADATA_URL: "" },
    { OAUTH_RESOURCE_METADATA_URL: "http://oauth.example.invalid/x" },
    { OAUTH_RESOURCE_ID: "mcp.example.invalid" },
    { OAUTH_TOKEN_TABLE: "" },
    { OAUTH_ACCOUNT_STATUS_TABLE: "bad name;rm" },
  ];
  for (const override of bad) {
    const ctx = setup();
    const r = run(ctx, ["deploy", "--account", ACCOUNT], { fnExists: 0, extraEnv: { ...OAUTH_IN, ...override } });
    assert.notEqual(r.status, 0, JSON.stringify(Object.keys(override)));
    assert.match(r.stderr, /OAUTH_MCP_AUTH가 켜졌는데/);
    assert.doesNotMatch(r.calls, /create-function|update-function|create-role|put-function/);
    noLeak(r);
  }
});

test("RPL-545 H1: OAuth를 끈(기준 없는) 상태에서 추가 허용 호스트가 남아 있으면 쓰기 전에 거부한다(fail-closed)", () => {
  const ctx = setup();
  const r = run(ctx, ["deploy", "--account", ACCOUNT], { fnExists: 1, extraEnv: { FAKE_HOSTS: `${URL_HOST_FAKE},${MCP_HOST}` } });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /승인된 MCP 호스트.*다릅니다/);
  assert.doesNotMatch(r.calls, /update-function/);
  assert.equal((r.stdout + r.stderr).includes(MCP_HOST), false);
});

test("RPL-545 H3 FAIL→PASS: 승인되지 않은 정상 형식 호스트는 쓰기 전에 거부하고, 승인된 호스트는 통과한다", () => {
  const rogue = run(setup(), ["deploy", "--account", ACCOUNT], { fnExists: 0, extraEnv: { ...OAUTH_IN, MCP_EXTRA_ALLOWED_HOSTS: `${MCP_HOST},rogue.example.invalid` } });
  assert.notEqual(rogue.status, 0);
  assert.match(rogue.stderr, /승인된 MCP 호스트.*다릅니다/);
  assert.doesNotMatch(rogue.calls, /create-function|create-role|put-function/);
  assert.equal((rogue.stdout + rogue.stderr).includes("rogue.example.invalid"), false);
  const only = run(setup(), ["deploy", "--account", ACCOUNT], { fnExists: 0, extraEnv: { ...OAUTH_IN, MCP_EXTRA_ALLOWED_HOSTS: "rogue.example.invalid" } });
  assert.notEqual(only.status, 0);
  assert.doesNotMatch(only.calls, /create-function/);
});

test("RPL-545 H4 FAIL→PASS: 다른 함수의 Function URL 호스트는 거부하고, 이 함수의 실제 URL 호스트는 통과한다", () => {
  const other = "zzz999.lambda-url.ap-northeast-2.on.aws";
  const ctxA = setup();
  seed(ctxA, ["url"]);
  const bad = run(ctxA, ["deploy", "--account", ACCOUNT], { fnExists: 1, extraEnv: { ...OAUTH_IN, ...OAUTH_FAKE, OAUTH_RESOURCE_ID: `https://${other}`, FAKE_OAUTH_RESOURCE_ID: `https://${other}` } });
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /Function URL과도 다릅니다/);
  assert.doesNotMatch(bad.calls, /update-function/);
  const badAsExtra = run(setup(), ["deploy", "--account", ACCOUNT], { fnExists: 0, extraEnv: { ...OAUTH_IN, MCP_EXTRA_ALLOWED_HOSTS: other } });
  assert.notEqual(badAsExtra.status, 0);
  assert.doesNotMatch(badAsExtra.calls, /create-function/);
  const ctxB = setup();
  seed(ctxB, ["url"]);
  const good = `https://${URL_HOST_FAKE}`;
  const ok = run(ctxB, ["deploy", "--account", ACCOUNT], { fnExists: 1, extraEnv: { ...OAUTH_IN, ...OAUTH_FAKE, OAUTH_RESOURCE_ID: good, FAKE_OAUTH_RESOURCE_ID: good } });
  assert.equal(ok.status, 0, ok.stderr);
});

test("RPL-545 H2: OAuth를 켰는데 MCP 호스트가 허용 호스트에 없거나 호스트 형식이 틀리면 쓰기 전에 실패한다", () => {
  const miss = run(setup(), ["deploy", "--account", ACCOUNT], { fnExists: 0, extraEnv: { ...OAUTH_IN } });
  assert.notEqual(miss.status, 0);
  assert.match(miss.stderr, /허용 호스트에 없고/);
  assert.doesNotMatch(miss.calls, /create-function/);
  const bad = run(setup(), ["deploy", "--account", ACCOUNT], { fnExists: 0, extraEnv: { MCP_EXTRA_ALLOWED_HOSTS: "bad host;x" } });
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /MCP_EXTRA_ALLOWED_HOSTS 형식/);
});

test("RPL-545 O5: 켜져 있는 OAuth를 입력이 끄려 하면 거부하고, ALLOW_OAUTH_DISABLE=1일 때만 진행한다", () => {
  const ctx = setup();
  const refused = run(ctx, ["deploy", "--account", ACCOUNT], { fnExists: 1, extraEnv: { ...OAUTH_FAKE, OAUTH_MCP_AUTH: "off" } });
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /ALLOW_OAUTH_DISABLE=1/);
  assert.doesNotMatch(refused.calls, /update-function/);
  const ctx2 = setup();
  const ok = run(ctx2, ["deploy", "--account", ACCOUNT], { fnExists: 1, extraEnv: { ...OAUTH_FAKE, OAUTH_MCP_AUTH: "off", ALLOW_OAUTH_DISABLE: "1" } });
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stderr, /MCP OAuth를 끕니다/);
});

test("RPL-545 O6: 모드 없이 OAuth 값만 있는 반쪽 설정은 거부한다", () => {
  const ctx = setup();
  const r = run(ctx, ["deploy", "--account", ACCOUNT], { fnExists: 0, extraEnv: { OAUTH_TOKEN_TABLE: OAUTH_IN.OAUTH_TOKEN_TABLE } });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /OAUTH_MCP_AUTH 없이/);
  assert.doesNotMatch(r.calls, /create-function/);
});
