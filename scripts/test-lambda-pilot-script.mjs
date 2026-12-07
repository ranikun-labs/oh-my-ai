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
const SCRIPT = path.resolve(here, "..", "server", "deploy", "lambda-pilot.sh");
const NAME = "ranikun-remote-harness-pilot";
const ACCOUNT = "123456789012"; // 시험용 예시 계정 ID
const TOKEN = "TESTTOKEN-existing-0123456789abcdef";
const NEW_TOKEN = "TESTTOKEN-new-fedcba9876543210";
const EMAIL = "pilot-alert@example.invalid";

// 가짜 aws: 인자 줄을 기록하고, 상태는 $FAKE_STATE 파일로 흉내 낸다. 환경변수 값 응답은 실제 AWS처럼 토큰을 돌려준다.
const FAKE_AWS = `#!/usr/bin/env bash
S="$FAKE_STATE"
echo "CALL $*" >> "$FAKE_LOG"
for a in "$@"; do
  case "$a" in
    file://*)
      f="\${a#file://}"
      if [ -f "$f" ]; then
        echo "FILE $(basename "$f") $(stat -c %a "$f")" >> "$FAKE_LOG"
        if grep -q REMOTE_HARNESS_PILOT_TOKEN "$f"; then echo "ENV_HAS_TOKEN" >> "$FAKE_LOG"; fi
      fi ;;
  esac
done
fail() { echo "$1" >&2; exit 254; }
while [ "$1" = "--profile" ] || [ "$1" = "--region" ]; do shift 2; done
SVC="$1"; SUB="$2"
if [ "\${FAKE_FAIL_CMD:-}" = "$SUB" ]; then echo "InjectedFailure" >&2; exit 1; fi
fn_exists() { [ "\${FAKE_FN_EXISTS:-0}" = 1 ] || [ -f "$S/fn" ]; }
case "$SVC" in
  sts) echo "$FAKE_ACCOUNT" ;;
  iam)
    case "$SUB" in
      get-role)
        if [ -f "$S/role" ]; then
          case "$*" in *Role.Arn*) echo "arn:aws:iam::123456789012:role/$NAME-exec" ;; esac
        else fail "NoSuchEntity"; fi ;;
      create-role) touch "$S/role" ;;
      delete-role) rm -f "$S/role" ;;
    esac ;;
  logs)
    case "$SUB" in
      describe-log-groups) if [ -f "$S/lg" ]; then echo "/aws/lambda/$NAME"; fi ;;
      create-log-group) touch "$S/lg" ;;
      delete-log-group) rm -f "$S/lg" ;;
    esac ;;
  lambda)
    case "$SUB" in
      get-function-configuration)
        fn_exists || fail "ResourceNotFoundException"
        case "$*" in
          *Environment.Variables.REMOTE_HARNESS_PILOT_TOKEN*) echo "$FAKE_TOKEN" ;;
          *Environment.Variables.REMOTE_HARNESS_ALLOWED_HOSTS*) echo "$FAKE_HOSTS" ;;
          *FunctionArn*) echo "arn:aws:lambda:ap-northeast-2:123456789012:function:$NAME" ;;
          *--query*) echo "Active Successful nodejs22.x arm64 256 10 src/lambda.handler" ;;
          *) echo "{\\"Environment\\":{\\"Variables\\":{\\"REMOTE_HARNESS_PILOT_TOKEN\\":\\"$FAKE_TOKEN\\"}}}" ;;
        esac ;;
      create-function)
        touch "$S/fn"
        echo "{\\"Environment\\":{\\"Variables\\":{\\"REMOTE_HARNESS_PILOT_TOKEN\\":\\"$FAKE_NEW_TOKEN\\"}}}" ;;
      update-function-code|update-function-configuration)
        echo "{\\"Environment\\":{\\"Variables\\":{\\"REMOTE_HARNESS_PILOT_TOKEN\\":\\"$FAKE_NEW_TOKEN\\"}}}" ;;
      put-function-concurrency) echo "\${@: -1}" > "$S/conc" ;;
      get-function-concurrency) if [ -f "$S/conc" ]; then cat "$S/conc"; else echo None; fi ;;
      get-function-url-config)
        [ -f "$S/url" ] || fail "ResourceNotFoundException"
        echo "https://abc123.lambda-url.ap-northeast-2.on.aws/" ;;
      create-function-url-config) touch "$S/url"; echo "{}" ;;
      delete-function-url-config) rm -f "$S/url" ;;
      add-permission)
        if [ -f "$S/perm" ]; then echo "ResourceConflictException" >&2; exit 254; fi
        touch "$S/perm" ;;
      remove-permission) rm -f "$S/perm" ;;
      delete-function) rm -f "$S/fn" ;;
    esac ;;
  budgets)
    case "$SUB" in
      describe-budget) fail "NotFoundException" ;;
    esac ;;
  *) echo "unknown service $SVC" >&2; exit 2 ;;
esac
exit 0
`;

const FAKE_NPM = `#!/usr/bin/env bash
echo "NPM $*" >> "$FAKE_LOG"
mkdir -p node_modules/@modelcontextprotocol/sdk
`;

// 출력 파일 경로는 첫 번째 옵션이 아닌 인자다 (zip -qr -X <out> server scripts).
const FAKE_ZIP = `#!/usr/bin/env bash
echo "ZIP $*" >> "$FAKE_LOG"
for a in "$@"; do
  case "$a" in -*) ;; *) echo fake-zip > "$a"; break ;; esac
done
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

function run(ctx, args, { account = ACCOUNT, fnExists = 0, stdin = "", extraEnv = {} } = {}) {
  const env = {
    PATH: `${ctx.bin}:${process.env.PATH}`,
    HOME: ctx.dir,
    TMPDIR: ctx.dir,
    FAKE_LOG: ctx.log,
    FAKE_STATE: ctx.state,
    FAKE_ACCOUNT: account,
    FAKE_TOKEN: TOKEN,
    FAKE_NEW_TOKEN: NEW_TOKEN,
    FAKE_HOSTS: "abc123.lambda-url.ap-northeast-2.on.aws",
    FAKE_FN_EXISTS: String(fnExists),
    LAMBDA_PILOT_SKIP_SMOKE: "1",
    LAMBDA_PILOT_RETRY_SLEEP: "0",
    ...extraEnv,
  };
  const result = spawnSync("bash", [SCRIPT, ...args], { env, input: stdin, encoding: "utf8" });
  const calls = fs.existsSync(ctx.log) ? fs.readFileSync(ctx.log, "utf8") : "";
  return { status: result.status, stdout: result.stdout, stderr: result.stderr, calls };
}

test("계정이 다르면 중단하고 변경 호출을 하지 않는다", () => {
  const ctx = setup();
  const r = run(ctx, ["stop", "--account", ACCOUNT], { account: "999999999999", fnExists: 1 });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /계정이 기대값과 다릅니다/);
  assert.doesNotMatch(r.calls, /put-function-concurrency/);
});

test("stop은 동시 실행을 0으로, resume은 2로 바꾼다", () => {
  const ctx = setup();
  const stop = run(ctx, ["stop", "--account", ACCOUNT], { fnExists: 1 });
  assert.equal(stop.status, 0, stop.stderr);
  assert.match(stop.calls, /put-function-concurrency .*--reserved-concurrent-executions 0/);
  assert.equal(fs.readFileSync(path.join(ctx.state, "conc"), "utf8").trim(), "0");
  const resume = run(ctx, ["resume", "--account", ACCOUNT], { fnExists: 1 });
  assert.equal(resume.status, 0, resume.stderr);
  assert.equal(fs.readFileSync(path.join(ctx.state, "conc"), "utf8").trim(), "2");
});

test("destroy는 확인 문구 없이 실행되지 않고, --yes면 삭제한다", () => {
  const ctx = setup();
  const refused = run(ctx, ["destroy", "--account", ACCOUNT], { fnExists: 1, stdin: "" });
  assert.notEqual(refused.status, 0);
  assert.doesNotMatch(refused.calls, /delete-function|delete-log-group|delete-role/);
  const yes = run(ctx, ["destroy", "--account", ACCOUNT, "--yes"], { fnExists: 1 });
  assert.equal(yes.status, 0, yes.stderr);
  assert.match(yes.calls, /lambda delete-function/);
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
  // Budgets는 Owner가 정한 이메일로만 만들고, 비용 호출은 us-east-1 Budgets 리전을 쓴다.
  assert.match(r.calls, /--region us-east-1 budgets create-budget/);
  assert.match(r.calls, /FILE notif-.*\.json 600/);
});

test("재배포: 함수가 있으면 create 대신 update를 쓰고 기존 토큰을 유지한다", () => {
  const ctx = setup();
  const r = run(ctx, ["deploy", "--account", ACCOUNT], { fnExists: 1 });
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.calls, /lambda create-function /);
  assert.match(r.calls, /update-function-code/);
  assert.doesNotMatch(r.calls, /OPENSSL/); // 새 토큰을 만들지 않았다
  assert.match(r.calls, /ENV_HAS_TOKEN/);
  for (const text of [r.stdout, r.stderr, r.calls]) {
    assert.equal(text.includes(TOKEN), false);
  }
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
  const r = run(ctx, ["deploy", "--account", ACCOUNT], { fnExists: 0, extraEnv: { FAKE_FAIL_CMD: "put-function-concurrency" } });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /이번 실행에서 만든 리소스/);
  assert.match(r.stderr, /Lambda 함수/);
  assert.equal(r.stderr.includes(NEW_TOKEN), false);
});

test("잘못된 Budgets 이메일이면 배포 호출 전에 중단한다", () => {
  const ctx = setup();
  const r = run(ctx, ["deploy", "--account", ACCOUNT, "--budget-email", "not-an-email"]);
  assert.notEqual(r.status, 0);
  assert.doesNotMatch(r.calls, /lambda create-function/);
});

test("스크립트에 xtrace(set -x)가 없다", () => {
  const text = fs.readFileSync(SCRIPT, "utf8");
  assert.doesNotMatch(text, /^\s*set -[a-z]*x/m);
  assert.doesNotMatch(text, /xtrace/);
});
