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
        if grep -q "mcp.devai.ranikunlabs.com" "$f"; then echo ENV_HAS_CUSTOM_HOSTS >> "$FAKE_LOG"; fi
        if grep -qF -- '"REMOTE_HARNESS_ALLOWED_HOSTS":"abc123.lambda-url.ap-northeast-2.on.aws,api.devai.ranikunlabs.com,mcp.devai.ranikunlabs.com"' "$f"; then echo ENV_HOSTS_CUSTOM_EXACT >> "$FAKE_LOG"; fi
        if grep -qF -- '"REMOTE_HARNESS_ALLOWED_HOSTS":"api.devai.ranikunlabs.com,mcp.devai.ranikunlabs.com"' "$f"; then echo ENV_HOSTS_CUSTOM_ONLY >> "$FAKE_LOG"; fi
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
SID=""; BN=""; DN=""; prev=""
for a in "$@"; do
  if [ "$prev" = "--statement-id" ]; then SID="$a"; fi
  if [ "$prev" = "--budget-name" ]; then BN="$a"; fi
  if [ "$prev" = "--domain-name" ]; then DN="$a"; fi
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
        case "$*" in
          *AuthType*) echo "$FAKE_URL_AUTH" ;;
          *) echo "https://abc123.lambda-url.ap-northeast-2.on.aws/" ;;
        esac ;;
      create-function-url-config) touch "$S/url"; echo '{}' ;;
      update-function-url-config) : ;;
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
  acm)
    case "$SUB" in
      list-certificates)
        if [ -f "$S/cert" ]; then echo "arn:aws:acm:ap-northeast-2:123456789012:certificate/fake"; else echo None; fi ;;
      request-certificate) touch "$S/cert"; echo "arn:aws:acm:ap-northeast-2:123456789012:certificate/fake" ;;
      describe-certificate)
        case "$*" in
          *DomainValidationOptions*) printf 'api.devai.ranikunlabs.com\\t_v1.api.devai.ranikunlabs.com\\tCNAME\\t_v1.acm-validations.aws.\\nmcp.devai.ranikunlabs.com\\t_v3.mcp.devai.ranikunlabs.com\\tCNAME\\t_v3.acm-validations.aws.\\n' ;;
          *SubjectAlternativeNames*) printf 'api.devai.ranikunlabs.com\\tmcp.devai.ranikunlabs.com\\n' ;;
          *Certificate.Status*) echo "$FAKE_CERT_STATUS" ;;
        esac ;;
      list-tags-for-certificate)
        case "$*" in
          *ManagedBy*) echo "$FAKE_TAG_MANAGED" ;;
          *) echo "$FAKE_TAG_PROJECT" ;;
        esac ;;
    esac ;;
  apigatewayv2)
    apigw_project() { if [ -n "$FAKE_APIGW_PROJECT" ]; then echo "$FAKE_APIGW_PROJECT"; else echo "$FAKE_TAG_PROJECT"; fi; }
    case "$SUB" in
      get-apis) if [ -f "$S/api" ]; then echo fakeapi01; else echo None; fi ;;
      get-api)
        case "$*" in
          *Tags.ManagedBy*) echo "$FAKE_TAG_MANAGED" ;;
          *) apigw_project ;;
        esac ;;
      create-api) touch "$S/api"; echo fakeapi01 ;;
      update-api) : ;;
      get-integrations) if [ -f "$S/integ" ]; then echo integ01; else echo None; fi ;;
      create-integration) touch "$S/integ"; echo integ01 ;;
      get-routes) if [ -f "$S/route" ]; then echo route01; else echo None; fi ;;
      create-route) touch "$S/route" ;;
      get-stage) if [ -f "$S/stage" ]; then echo '$default'; else fail NotFoundException; fi ;;
      create-stage) touch "$S/stage" ;;
      get-domain-name)
        if [ ! -f "$S/dom-$DN" ]; then fail NotFoundException; fi
        case "$*" in
          *Tags.ManagedBy*) echo "$FAKE_TAG_MANAGED" ;;
          *Tags.Project*) apigw_project ;;
          *ApiGatewayDomainName*) echo "d-fake1234.execute-api.ap-northeast-2.amazonaws.com" ;;
          *) echo "$DN" ;;
        esac ;;
      create-domain-name) touch "$S/dom-$DN"; echo "$DN" ;;
      get-api-mappings)
        if [ -f "$S/map-$DN" ]; then
          MAPAPI="$(cat "$S/map-$DN")"
          if [ -z "$MAPAPI" ]; then MAPAPI=fakeapi01; fi
          case "$*" in
            *ApiMappingId*)
              case "$*" in
                *"ApiId=='fakeapi01'"*) if [ "$MAPAPI" = fakeapi01 ]; then echo "map-$MAPAPI"; else echo None; fi ;;
                *) echo "map-$MAPAPI" ;;
              esac ;;
            *) echo "$MAPAPI" ;;
          esac
        else echo None; fi ;;
      create-api-mapping) echo fakeapi01 > "$S/map-$DN" ;;
      delete-api-mapping) rm -f "$S/map-$DN" ;;
      delete-domain-name) rm -f "$S/dom-$DN" ;;
      delete-api) rm -f "$S/api" ;;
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
    FAKE_CERT_STATUS: "ISSUED",
    FAKE_APIGW_PROJECT: "",
    FAKE_URL_AUTH: "NONE",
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

const deleteCalls = /CALL .* (delete-function|delete-role|delete-log-group|delete-budget|delete-function-url-config|remove-permission|delete-api |delete-api-mapping|delete-domain-name)/;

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

// ---- RPL-521: 커스텀 도메인(API Gateway HTTP API 1개 + 도메인 3개). 기본 꺼짐.
// --custom-domain 또는 LAMBDA_PILOT_CUSTOM_DOMAIN=1일 때만 acm·apigatewayv2를 부른다.

// oauth 도메인은 이 변경에서 뺐다 (OAuth Lambda 배포 경로가 없다, RPL-521 F4).
const CUSTOM_HOST_NAMES = ["api.devai.ranikunlabs.com", "mcp.devai.ranikunlabs.com"];
// 인증서·API·도메인·매핑이 모두 준비된 상태 (Function URL 잠금 전제, RPL-521 F1).
const READY_MARKS = ["cert", "api", ...CUSTOM_HOST_NAMES.flatMap(h => [`dom-${h}`, `map-${h}`])];
const CUSTOM_CALL = /CALL .*(acm |apigatewayv2 |pilot-apigw-invoke)/;
const CUSTOM_STATE_MARKS = ["cert", "api", "integ", "route", "stage", "perm-pilot-apigw-invoke",
  ...CUSTOM_HOST_NAMES.flatMap(h => [`dom-${h}`, `map-${h}`])];

function countCalls(calls, re) {
  return calls.split("\n").filter(line => re.test(line)).length;
}

// 모든 --source-arn은 이 테스트의 API(fakeapi01) 하나로 좁혀져 있어야 한다. 와일드카드는 끝의 /*/* 뿐이다.
function assertApiScopedSourceArns(calls) {
  const arns = [...calls.matchAll(/--source-arn (\S+)/g)].map(m => m[1]);
  for (const arn of arns) {
    assert.equal(arn, `arn:aws:execute-api:${REGION}:${ACCOUNT}:fakeapi01/*/*`);
  }
  return arns.length;
}

test("RPL-521 OFF: 기본 deploy·stop·destroy는 acm·apigatewayv2를 부르지 않고 커스텀 상태를 건드리지 않는다", () => {
  const ctx = setup();
  seed(ctx, [...CUSTOM_STATE_MARKS, "fn", "role", "lg", "url"]);
  const d = run(ctx, ["deploy", "--account", ACCOUNT], { fnExists: 1 });
  assert.equal(d.status, 0, d.stderr);
  assert.doesNotMatch(d.calls, CUSTOM_CALL);
  assert.doesNotMatch(d.calls, /ENV_HOSTS_CUSTOM_EXACT|ENV_HAS_CUSTOM_HOSTS/);
  assert.doesNotMatch(d.stdout + d.stderr, /인증서|CNAME/);
  const s = run(ctx, ["stop", "--account", ACCOUNT], { fnExists: 1 });
  assert.equal(s.status, 0, s.stderr);
  assert.doesNotMatch(s.calls, CUSTOM_CALL);
  const x = run(ctx, ["destroy", "--account", ACCOUNT, "--yes"], { fnExists: 1 });
  assert.equal(x.status, 0, x.stderr);
  assert.doesNotMatch(x.calls, CUSTOM_CALL);
});

test("RPL-521 ON 첫 실행: 인증서·API·통합·라우트·스테이지·권한·도메인 3개·매핑 3개를 한 번씩 만들고 허용 호스트에 커스텀 3개를 넣는다", () => {
  const ctx = setup();
  const r = run(ctx, ["deploy", "--account", ACCOUNT, "--custom-domain"], { fnExists: 0 });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(countCalls(r.calls, /CALL .*acm request-certificate /), 1);
  assert.equal(countCalls(r.calls, /CALL .*apigatewayv2 create-api /), 1);
  assert.equal(countCalls(r.calls, /CALL .*apigatewayv2 create-integration /), 1);
  assert.equal(countCalls(r.calls, /CALL .*apigatewayv2 create-route /), 1);
  assert.equal(countCalls(r.calls, /CALL .*apigatewayv2 create-stage /), 1);
  assert.equal(countCalls(r.calls, /CALL .*apigatewayv2 create-domain-name /), 2);
  assert.equal(countCalls(r.calls, /CALL .*apigatewayv2 create-api-mapping /), 2);
  assert.equal(countCalls(r.calls, /CALL .*add-permission .*--statement-id pilot-apigw-invoke /), 1);
  assert.equal(assertApiScopedSourceArns(r.calls), 1);
  assert.match(r.calls, /--principal apigateway\.amazonaws\.com/);
  assert.match(r.calls, /create-integration .*--integration-type AWS_PROXY .*--payload-format-version 2\.0/);
  assert.match(r.calls, /create-route .*--route-key \$default/);
  assert.match(r.calls, /create-stage .*--stage-name \$default .*--auto-deploy/);
  assert.match(r.calls, /create-api-mapping .*--stage \$default/);
  assert.match(r.calls, /ENV_HOSTS_CUSTOM_EXACT/);
  assert.match(r.stderr, /d-fake1234\.execute-api/);
  for (const text of [r.stdout, r.stderr, r.calls]) {
    assert.equal(text.includes(TOKEN), false);
    assert.equal(text.includes(NEW_TOKEN), false);
  }
});

test("RPL-521 ON 재실행: 이미 있는 인증서·API·통합·라우트·스테이지·도메인·매핑은 전부 건너뛴다", () => {
  const ctx = setup();
  seed(ctx, ["fn", "cert", "api", "integ", "route", "stage", ...CUSTOM_HOST_NAMES.flatMap(h => [`dom-${h}`, `map-${h}`])]);
  const r = run(ctx, ["deploy", "--account", ACCOUNT, "--custom-domain"], { fnExists: 1 });
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.calls, /CALL .*(acm request-certificate |apigatewayv2 create-(api|integration|route|stage|domain-name|api-mapping) )/);
  assert.match(r.stderr, /인증서 재사용/);
  assert.match(r.stderr, /HTTP API 재사용/);
  assert.match(r.stderr, /도메인 존재/);
  // 권한 추가는 한 번 호출하고, 이미 있으면 ResourceConflict를 건너뛴다.
  assert.equal(assertApiScopedSourceArns(r.calls), 1);
});

test("RPL-521 ON 인증서 미발급: 검증 CNAME을 출력하고 멈춘다. 함수 배포는 끝나 있고, HTTP API·도메인·권한은 만들지 않는다", () => {
  const ctx = setup();
  const r = run(ctx, ["deploy", "--account", ACCOUNT, "--custom-domain"], { fnExists: 0, extraEnv: { FAKE_CERT_STATUS: "PENDING_VALIDATION" } });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /_v1\.acm-validations\.aws\./);
  assert.match(r.stderr, /_v3\.acm-validations\.aws\./);
  assert.match(r.stderr, /DNS only/);
  assert.match(r.stderr, /다시 실행/);
  assert.equal(countCalls(r.calls, /CALL .*acm request-certificate /), 1);
  assert.match(r.calls, /create-function /);
  // 쓰기 전 점검의 읽기 호출(get-apis 등)은 허용한다. 만들기·바꾸기 호출만 없어야 한다.
  assert.doesNotMatch(r.calls, /CALL .*apigatewayv2 (create|update|delete)-/);
  assert.doesNotMatch(r.calls, /pilot-apigw-invoke/);
});

test("RPL-521 ON HTTP API가 남의 것이면 쓰기 전에 중단한다 (함수·역할·인증서·API 생성 없음)", () => {
  const ctx = setup();
  seed(ctx, ["api"]);
  const r = run(ctx, ["deploy", "--account", ACCOUNT, "--custom-domain"], { fnExists: 0, extraEnv: { FAKE_APIGW_PROJECT: "someone-else" } });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /건드리지 않았습니다/);
  assert.doesNotMatch(r.calls, /create-function|create-role|put-role-policy|create-log-group|request-certificate|create-api |create-domain-name/);
});

test("RPL-521 ON 도메인이 다른 API에 붙어 있으면 쓰기 전에 중단한다", () => {
  const ctx = setup();
  seed(ctx, [`dom-${CUSTOM_HOST_NAMES[0]}`, `map-${CUSTOM_HOST_NAMES[0]}`]);
  const r = run(ctx, ["deploy", "--account", ACCOUNT, "--custom-domain"], { fnExists: 0 });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /다른 API에 연결/);
  assert.doesNotMatch(r.calls, /create-function|request-certificate|create-api |create-domain-name|create-api-mapping/);
});

test("RPL-521 ON 설정: --custom-domain과 LAMBDA_PILOT_CUSTOM_DOMAIN=1은 같은 효과이고, 그 밖의 값은 AWS 호출 전에 중단한다", () => {
  const viaEnv = run(setup(), ["deploy", "--account", ACCOUNT], { fnExists: 0, extraEnv: { LAMBDA_PILOT_CUSTOM_DOMAIN: "1" } });
  assert.equal(viaEnv.status, 0, viaEnv.stderr);
  assert.equal(countCalls(viaEnv.calls, /CALL .*acm request-certificate /), 1);
  const bad = run(setup(), ["deploy", "--account", ACCOUNT], { fnExists: 0, extraEnv: { LAMBDA_PILOT_CUSTOM_DOMAIN: "yes" } });
  assert.notEqual(bad.status, 0);
  assert.equal(bad.calls, "");
});

test("RPL-521 ON destroy: 소유 확인 뒤 함수 → 매핑 → 도메인 → API 순으로 지우고, ACM 인증서는 남긴다", () => {
  const ctx = setup();
  seed(ctx, ["fn", "role", "lg", "rolepolicy", `budget-${BUDGET_LOW}`, `budget-${BUDGET_HIGH}`, "cert", "api", ...CUSTOM_HOST_NAMES.flatMap(h => [`dom-${h}`, `map-${h}`])]);
  const r = run(ctx, ["destroy", "--account", ACCOUNT, "--yes", "--custom-domain"], { fnExists: 1 });
  assert.equal(r.status, 0, r.stderr);
  const fnAt = r.calls.search(/CALL .*lambda delete-function /);
  const mapAt = r.calls.search(/CALL .*apigatewayv2 delete-api-mapping /);
  const domAt = r.calls.search(/CALL .*apigatewayv2 delete-domain-name /);
  const apiAt = r.calls.search(/CALL .*apigatewayv2 delete-api /);
  assert.ok(fnAt >= 0 && mapAt > fnAt && domAt > mapAt && apiAt > domAt, "순서: 함수 → 매핑 → 도메인 → API");
  assert.equal(countCalls(r.calls, /CALL .*apigatewayv2 delete-domain-name /), 2);
  assert.equal(countCalls(r.calls, /CALL .*apigatewayv2 delete-api-mapping /), 2);
  assert.doesNotMatch(r.calls, /CALL .*acm /);
});

test("RPL-521 ON destroy: HTTP API가 남의 것이면 아무것도 지우지 않는다", () => {
  const ctx = setup();
  seed(ctx, ["fn", "role", "lg", "api", `budget-${BUDGET_LOW}`]);
  const r = run(ctx, ["destroy", "--account", ACCOUNT, "--yes", "--custom-domain"], { fnExists: 1, extraEnv: { FAKE_APIGW_PROJECT: "someone-else" } });
  assert.notEqual(r.status, 0);
  assert.doesNotMatch(r.calls, deleteCalls);
});

test("RPL-521 ON이어도 stop·resume은 커스텀 리소스를 건드리지 않는다", () => {
  const ctx = setup();
  seed(ctx, [...CUSTOM_STATE_MARKS, "fn"]);
  const s = run(ctx, ["stop", "--account", ACCOUNT, "--custom-domain"], { fnExists: 1 });
  assert.equal(s.status, 0, s.stderr);
  const u = run(ctx, ["resume", "--account", ACCOUNT, "--custom-domain"], { fnExists: 1 });
  assert.equal(u.status, 0, u.stderr);
  assert.doesNotMatch(u.calls, CUSTOM_CALL);
});

test("RPL-521 스크립트 정적 점검: source ARN은 한 줄뿐이고 API ID로 좁혀져 있으며, apigateway 권한에 principal '*'가 없다", () => {
  const text = fs.readFileSync(SCRIPT, "utf8");
  const lines = text.split("\n").filter(l => /--source-arn/.test(l));
  assert.equal(lines.length, 1);
  assert.match(text, /--source-arn "arn:aws:execute-api:\$REGION:\$ACCOUNT:\$API_ID\/\*\/\*"/);
  assert.doesNotMatch(text, /apigateway[^\n]*--principal '\*'/);
});

// ---- RPL-521 (추가): execute-api 기본 주소 끄기, Function URL 잠금(iam) 또는 삭제(delete). 기본 꺼짐.

test("RPL-521 execute-api: 새 HTTP API는 --disable-execute-api-endpoint로 만들고, 재사용하면 update-api로 같은 값을 맞춘다", () => {
  const created = run(setup(), ["deploy", "--account", ACCOUNT, "--custom-domain"], { fnExists: 0 });
  assert.equal(created.status, 0, created.stderr);
  assert.equal(countCalls(created.calls, /CALL .*apigatewayv2 create-api .*--disable-execute-api-endpoint/), 1);

  const ctx = setup();
  seed(ctx, ["fn", "api", "cert", "integ", "route", "stage", ...CUSTOM_HOST_NAMES.flatMap(h => [`dom-${h}`, `map-${h}`])]);
  const reused = run(ctx, ["deploy", "--account", ACCOUNT, "--custom-domain"], { fnExists: 1 });
  assert.equal(reused.status, 0, reused.stderr);
  assert.doesNotMatch(reused.calls, /CALL .*apigatewayv2 create-api /);
  assert.equal(countCalls(reused.calls, /CALL .*apigatewayv2 update-api --api-id fakeapi01 --disable-execute-api-endpoint/), 1);
});

test("RPL-521 Function URL OFF: 기본 deploy는 URL 설정을 바꾸거나 지우지 않는다 (기존 NONE 생성 그대로)", () => {
  const ctx = setup();
  seed(ctx, ["fn", "url", "perm-pilot-public-url", "perm-pilot-invoke-via-url"]);
  const r = run(ctx, ["deploy", "--account", ACCOUNT], { fnExists: 1, extraEnv: { FAKE_URL_AUTH: "NONE" } });
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.calls, /CALL .*(update-function-url-config|delete-function-url-config|remove-permission)/);

  const fresh = run(setup(), ["deploy", "--account", ACCOUNT], { fnExists: 0 });
  assert.equal(fresh.status, 0, fresh.stderr);
  assert.equal(countCalls(fresh.calls, /CALL .*lambda create-function-url-config --function-name \S+ --auth-type NONE/), 1);
});

test("RPL-521 Function URL iam: 기존 URL의 인증을 AWS_IAM으로 한 번 바꾸고 공개 권한 2개를 뺀다", () => {
  const ctx = setup();
  seed(ctx, ["fn", "url", "perm-pilot-public-url", "perm-pilot-invoke-via-url", ...READY_MARKS]);
  const r = run(ctx, ["deploy", "--account", ACCOUNT, "--custom-domain", "--function-url-lockdown", "iam"], {
    fnExists: 1, extraEnv: { FAKE_URL_AUTH: "NONE" },
  });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(countCalls(r.calls, /CALL .*lambda update-function-url-config .*--auth-type AWS_IAM/), 1);
  assert.equal(countCalls(r.calls, /CALL .*lambda remove-permission .*--statement-id pilot-public-url/), 1);
  assert.equal(countCalls(r.calls, /CALL .*lambda remove-permission .*--statement-id pilot-invoke-via-url/), 1);
  assert.doesNotMatch(r.calls, /CALL .*(create-function-url-config|delete-function-url-config)/);
  assert.doesNotMatch(r.calls, /CALL .*add-permission .*pilot-public-url/);
  assert.equal(fs.existsSync(stateFile(ctx, "perm-pilot-public-url")), false);
});

test("RPL-521 Function URL iam: 이미 AWS_IAM이면 인증 변경 호출을 하지 않는다", () => {
  const ctx = setup();
  seed(ctx, ["fn", "url", ...READY_MARKS]);
  const r = run(ctx, ["deploy", "--account", ACCOUNT, "--custom-domain", "--function-url-lockdown", "iam"], {
    fnExists: 1, extraEnv: { FAKE_URL_AUTH: "AWS_IAM" },
  });
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.calls, /CALL .*update-function-url-config/);
});

test("RPL-521 Function URL delete: --yes와 --custom-domain 없이는 AWS 호출 전에 중단한다", () => {
  const noYes = run(setup(), ["deploy", "--account", ACCOUNT, "--custom-domain", "--function-url-lockdown", "delete"], { fnExists: 1 });
  assert.notEqual(noYes.status, 0);
  assert.match(noYes.stderr, /--yes가 필요합니다/);
  assert.equal(noYes.calls, "");
  const noCustom = run(setup(), ["deploy", "--account", ACCOUNT, "--yes", "--function-url-lockdown", "delete"], { fnExists: 1 });
  assert.notEqual(noCustom.status, 0);
  assert.match(noCustom.stderr, /--custom-domain과 함께/);
  assert.equal(noCustom.calls, "");
});

test("RPL-521 Function URL delete: --yes와 --custom-domain이 있으면 URL 설정과 공개 권한 2개를 지우고, 허용 호스트는 커스텀 3개만 남긴다", () => {
  const ctx = setup();
  seed(ctx, ["fn", "url", "perm-pilot-public-url", "perm-pilot-invoke-via-url", ...READY_MARKS]);
  const r = run(ctx, ["deploy", "--account", ACCOUNT, "--yes", "--custom-domain", "--function-url-lockdown", "delete"], { fnExists: 1 });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(countCalls(r.calls, /CALL .*lambda delete-function-url-config /), 1);
  assert.equal(countCalls(r.calls, /CALL .*lambda remove-permission .*--statement-id pilot-public-url/), 1);
  assert.equal(countCalls(r.calls, /CALL .*lambda remove-permission .*--statement-id pilot-invoke-via-url/), 1);
  assert.doesNotMatch(r.calls, /CALL .*(create-function-url-config|update-function-url-config)/);
  assert.match(r.calls, /ENV_HOSTS_CUSTOM_ONLY/);
  assert.doesNotMatch(r.stdout + r.stderr, /https:\/\/abc123/);
});

// ---- RPL-521 F1: 커스텀 도메인이 준비되기 전에는 Function URL 잠금 호출이 없다.
// ---- RPL-521 F5: destroy는 이 API의 매핑만 지운다.

test("RPL-521 F1 회귀: 인증서가 ISSUED가 아니면 iam 잠금을 요청해도 update·delete Function URL 호출이 없다", () => {
  const ctx = setup();
  seed(ctx, ["fn", "url", "cert", "api", ...CUSTOM_HOST_NAMES.flatMap(h => [`dom-${h}`, `map-${h}`])]);
  const r = run(ctx, ["deploy", "--account", ACCOUNT, "--custom-domain", "--function-url-lockdown", "iam"], {
    fnExists: 1, extraEnv: { FAKE_URL_AUTH: "NONE", FAKE_CERT_STATUS: "PENDING_VALIDATION" },
  });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /잠금을 건너뛰었습니다/);
  assert.doesNotMatch(r.calls, /CALL .*(update-function-url-config|delete-function-url-config|create-function-url-config|remove-permission)/);
});

test("RPL-521 F1 회귀: 같은 조건에서 delete 잠금도 URL 호출 없이 중단한다", () => {
  const ctx = setup();
  seed(ctx, ["fn", "url", "cert", "api", ...CUSTOM_HOST_NAMES.flatMap(h => [`dom-${h}`, `map-${h}`])]);
  const r = run(ctx, ["deploy", "--account", ACCOUNT, "--yes", "--custom-domain", "--function-url-lockdown", "delete"], {
    fnExists: 1, extraEnv: { FAKE_CERT_STATUS: "PENDING_VALIDATION" },
  });
  assert.notEqual(r.status, 0);
  assert.doesNotMatch(r.calls, /CALL .*(update-function-url-config|delete-function-url-config)/);
});

test("RPL-521 F1 회귀: 도메인 매핑이 이 API를 가리키지 않으면 잠금 호출 없이 중단한다", () => {
  const ctx = setup();
  // 매핑 한 개가 다른 API(foreignapi99)를 가리킨다.
  seed(ctx, ["fn", "url", "cert", "api", `dom-${CUSTOM_HOST_NAMES[0]}`, `dom-${CUSTOM_HOST_NAMES[1]}`, `map-${CUSTOM_HOST_NAMES[1]}`]);
  fs.writeFileSync(stateFile(ctx, `map-${CUSTOM_HOST_NAMES[0]}`), "foreignapi99");
  const r = run(ctx, ["deploy", "--account", ACCOUNT, "--custom-domain", "--function-url-lockdown", "iam"], { fnExists: 1 });
  assert.notEqual(r.status, 0);
  // 쓰기 전 점검(다른 API에 연결)이 먼저 잡는다. 어느 쪽이든 잠금 호출 전에 멈춘다.
  assert.match(r.stderr, /다른 API에 연결|이 API에 매핑돼 있지 않다/);
  assert.doesNotMatch(r.calls, /CALL .*(update-function-url-config|delete-function-url-config|remove-permission)/);
});

test("RPL-521 F5: destroy는 다른 API를 가리키는 매핑을 건드리지 않고, 그 도메인도 지우지 않는다", () => {
  const ctx = setup();
  seed(ctx, ["fn", "role", "lg", `budget-${BUDGET_LOW}`, `budget-${BUDGET_HIGH}`, "cert", "api",
    `dom-${CUSTOM_HOST_NAMES[0]}`, `map-${CUSTOM_HOST_NAMES[0]}`, `dom-${CUSTOM_HOST_NAMES[1]}`]);
  // mcp 도메인의 매핑은 다른 API(foreignapi99)다.
  fs.writeFileSync(stateFile(ctx, `map-${CUSTOM_HOST_NAMES[1]}`), "foreignapi99");
  const r = run(ctx, ["destroy", "--account", ACCOUNT, "--yes", "--custom-domain"], { fnExists: 1 });
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.calls, new RegExp(`CALL .*delete-api-mapping --domain-name ${CUSTOM_HOST_NAMES[1].replace(/\./g, "\\.")} `));
  assert.doesNotMatch(r.calls, new RegExp(`CALL .*delete-domain-name --domain-name ${CUSTOM_HOST_NAMES[1].replace(/\./g, "\\.")}`));
  assert.match(r.calls, new RegExp(`CALL .*delete-api-mapping --domain-name ${CUSTOM_HOST_NAMES[0].replace(/\./g, "\\.")} `));
  assert.match(r.calls, new RegExp(`CALL .*delete-domain-name --domain-name ${CUSTOM_HOST_NAMES[0].replace(/\./g, "\\.")}`));
  assert.ok(fs.existsSync(stateFile(ctx, `map-${CUSTOM_HOST_NAMES[1]}`)), "남의 매핑 표식은 그대로 있다");
});
