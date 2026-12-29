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
const API_HOST = "mcp.example.invalid"; // 커스텀 도메인 시험 값 (RPL-446: API Gateway 뒤 호스트)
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
# 다른 사람이 배포 중에 함수 설정을 바꾸는 일을 흉내 낸다. 바뀔 때마다 RevisionId도 바뀐다.
bump() { echo x >> "$S/rev"; }
revision() { echo "rev-$(cat "$S/rev" 2>/dev/null | wc -l | tr -d ' ')"; }
change() {
  if [ -n "$FAKE_CHANGE_AT" ] && [ ! -f "$S/changed" ] && printf '%s' "$1" | grep -q -- "$FAKE_CHANGE_AT"; then
    touch "$S/changed"; printf '%s' "$FAKE_CHANGE" | sed 's/^[^=]*=//' > "$S/over-$(printf '%s' "$FAKE_CHANGE" | sed 's/=.*//')"; bump
  fi
}
change "$*"
want=""; prev=""
for a in "$@"; do if [ "$prev" = "--revision-id" ]; then want="$a"; fi; prev="$a"; done
if [ -n "$want" ] && [ "$want" != "$(revision)" ]; then echo "PreconditionFailedException: revision" >&2; exit 254; fi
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
if [ "$SVC" = build-running ]; then exit 0; fi
if [ "$SVC" = sts ]; then echo "$FAKE_ACCOUNT"; exit 0; fi
case "$SVC:$SUB" in
  lambda:get-function-configuration)
    if ! fn_exists; then fail; fi
    case "$*" in
      *"keys(Environment.Variables"*)
        for f in "$S"/over-*; do if [ -s "$f" ]; then printf '%s\n' "$f" | sed 's/.*over-//'; fi; done
        if [ -f "$S/fn-env.json" ]; then grep -o '"[A-Z_]*":"' "$S/fn-env.json" | tr -d '":'; else printenv | sed -n 's/^FAKE_VAR_\([A-Z_]*\)=.*/\1/p'; fi ;;
      *Environment.Variables.*)
        key="$(printf '%s' "$*" | sed -n 's/.*Environment\.Variables\.\([A-Z_]*\).*/\1/p')"
        # FAKE_CONF_ERR_KEY와 같은 변수만 읽기 오류로 실패시킨다 (RPL-545: 허용 호스트 읽기 실패).
        if [ -n "$FAKE_CONF_ERR_KEY" ] && [ "$key" = "$FAKE_CONF_ERR_KEY" ]; then echo "AccessDeniedException: denied" >&2; exit 255; fi
        if [ -f "$S/over-$key" ]; then v="$(cat "$S/over-$key")"
        elif [ -f "$S/fn-env.json" ]; then v="$(sed -n "s/.*\"$key\":\"\([^\"]*\)\".*/\1/p" "$S/fn-env.json")"
        else v="$(printenv "FAKE_VAR_$key" || true)"; fi
        if [ -n "$v" ]; then printf '%s' "$v"; else echo None; fi ;;
      *RevisionId*) revision ;;
      *FunctionArn*) echo "arn:aws:lambda:$REG:$FAKE_ACCOUNT:function:$FAKE_FN_NAME" ;;
      *Description*) if [ -f "$S/desc" ]; then cat "$S/desc"; else printf '%s' "$FAKE_DESC"; fi ;;
      *) echo Active ;;
    esac ;;
  lambda:list-tags)
    case "$*" in *ManagedBy*) echo script ;; *) echo remote-harness-pilot ;; esac ;;
  lambda:get-function-url-config)
    # FAKE_URL_ERR=1이면 URL 조회가 찾을 수 없음이 아닌 오류로 실패한다 (RPL-545).
    if [ "$FAKE_URL_ERR" = "1" ]; then echo "AccessDeniedException: denied" >&2; exit 255; fi
    if ! url_exists; then fail; fi
    echo "https://abc123.lambda-url.ap-northeast-2.on.aws/" ;;
  lambda:create-function)
    touch "$S/fn"; cp "$S/last-env.json" "$S/fn-env.json"; bump; store_desc "$@"; echo '{}' ;;
  lambda:update-function-code)
    bump; echo '{}' ;;
  lambda:update-function-configuration)
    cp "$S/last-env.json" "$S/fn-env.json"; bump; store_desc "$@"; echo '{}' ;;
  lambda:wait)
    : ;;
  lambda:create-function-url-config)
    touch "$S/url"; echo '{}' ;;
  lambda:get-function-concurrency)
    echo 2 ;;
  lambda:get-policy)
    # FAKE_POLICY_ERR=1이면 찾을 수 없음이 아닌 읽기 오류를 낸다 (RPL-545).
    if [ "$FAKE_POLICY_ERR" = "1" ]; then echo "AccessDeniedException: denied" >&2; exit 255; fi
    # FAKE_PERM_SIDS(쉼표 목록)이 있으면 그 Sid만 가진 권한 정책을 돌려준다 (RPL-545: Sid별 확인).
    if [ -n "$FAKE_PERM_SIDS" ]; then
      out='{"Statement":['; sep=""
      for s in $(echo "$FAKE_PERM_SIDS" | tr ',' ' '); do out="$out$sep{\"Sid\":\"$s\"}"; sep=","; done
      echo "$out]}"
    # FAKE_PERM=1이면 이 스크립트가 남긴 공개 호출 권한이 있는 것처럼 돌려준다 (RPL-446).
    elif [ "$FAKE_PERM" = "1" ]; then echo '{"Statement":[{"Sid":"pilot-public-url"}]}'; else fail; fi ;;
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
    case "$*" in
      *retentionInDays*) if [ "$FAKE_LG_EXISTS" = "1" ] || [ -f "$S/lg" ]; then echo "$FAKE_LOG_RET_DAYS"; fi ;;
      *) if [ "$FAKE_LG_EXISTS" = "1" ] || [ -f "$S/lg" ]; then echo "$FAKE_LOG_GROUP"; fi ;;
    esac ;;
  logs:list-tags-for-resource)
    # FAKE_LOG_TF=1이면 Terraform 소유 로그 그룹(RanikunRuntime 태그만 있음)을 흉내 낸다 (RPL-446).
    if [ "$FAKE_LOG_TF" = "1" ]; then
      case "$*" in *RanikunRuntime*) echo "$FAKE_LOG_TF_VALUE" ;; *) echo None ;; esac
    else
      case "$*" in *ManagedBy*) echo script ;; *) echo remote-harness-pilot ;; esac
    fi ;;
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
aws build-running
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
    FAKE_LG_EXISTS: "0",
    FAKE_LOG_RET_DAYS: "",
    FAKE_LOG_TF: "0",
    FAKE_LOG_TF_VALUE: "password-dev",
    FAKE_PERM: "0",
    FAKE_DESC: `src=${HEAD_SHA}`,
    ...extraEnv,
  };
  // RPL-667: 시범 함수가 아닌 함수를 새로 만들 때는 동시 실행 값을 명시해야 한다. 새로 만드는 deploy 호출에만 5를 붙인다.
  // 재배포(fnExists=1)와 옵션을 직접 준 호출에는 붙이지 않는다.
  const needsConc = args[0] === "deploy" && fnExists === 0 && !args.includes("--reserved-concurrency");
  const finalArgs = needsConc ? [...args, "--reserved-concurrency", "5"] : args;
  const result = spawnSync("bash", [SCRIPT, ...finalArgs], { env, encoding: "utf8" });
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

const ISSUER = "https://oauth.example.invalid";

test("OAUTH_ISSUER(RPL-547): 주면 환경에 들어가고, 재배포 때 유지되며, 없으면 키를 넣지 않는다", () => {
  const given = run(setup(), DEPLOY, { extraEnv: { ...ONE, OAUTH_ISSUER: ISSUER } });
  assert.equal(given.status, 0, given.out);
  assert.equal(given.written.OAUTH_ISSUER, ISSUER);
  assert.equal(given.out.includes(ISSUER), false, "값은 출력하지 않는다");

  const kept = run(setup(), DEPLOY, { fnExists: 1, url: 1, extraEnv: { ...ONE, FAKE_VAR_OAUTH_ISSUER: ISSUER } });
  assert.equal(kept.status, 0, kept.out);
  assert.equal(kept.written.OAUTH_ISSUER, ISSUER, "재배포로 발급자 값이 사라지면 안 된다");

  const none = run(setup(), DEPLOY, { extraEnv: ONE });
  assert.equal(none.status, 0, none.out);
  assert.equal("OAUTH_ISSUER" in none.written, false);
});

test("OAUTH_ISSUER(RPL-547): 형식이 틀리면 쓰기 전에 중단하고 값을 출력하지 않는다", () => {
  for (const bad of ["http://oauth.example.invalid", "https://oauth.example.invalid/", "https://oauth.example.invalid?x=1", "https://u@oauth.example.invalid"]) {
    const r = run(setup(), DEPLOY, { extraEnv: { ...ONE, OAUTH_ISSUER: bad } });
    assert.notEqual(r.status, 0, bad);
    // 원래 사유로 거부됐는지 확인한다 (새 동시성 옵션 검사에 걸려 우연히 멈추지 않았다)
    assert.match(r.out, /중단:/);
    assert.doesNotMatch(r.out, /reserved-concurrency/);
    assert.doesNotMatch(r.calls, WRITE, bad);
    assert.equal(r.written, null, bad);
    assert.equal(r.out.includes(bad), false);
  }
});

// 문서 허브 설정 (RPL-633, 발효 전, 기본 꺼짐)
const HUB_FN = "example-document-hub";
const SINCE = "1700000000";
// 허용 계정 해시 목록(RPL-633). 형식만 맞는 가짜 값이다. 실제 계정 해시가 아니다.
const HUB_ACCOUNTS = ["a".repeat(64), "b".repeat(64)].join(",");
const HUB = { OAUTH_DOCUMENT_SCOPES: "on", OAUTH_DOCUMENT_SCOPES_SINCE: SINCE, OHMYAI_DOCUMENT_HUB_TOOLS: "on", OHMYAI_DOCUMENT_HUB_FUNCTION: HUB_FN, OHMYAI_DOCUMENT_HUB_ACCOUNT_HASHES: HUB_ACCOUNTS };
const onFunction = vars => Object.fromEntries(Object.entries(vars).map(([k, v]) => [`FAKE_VAR_${k}`, v]));
const hubKeys = written => Object.fromEntries(Object.entries(written).filter(([k]) => /DOCUMENT/.test(k)));
const EXISTING = { fnExists: 1, url: 1 };

test("문서 허브: 설정이 없으면 새 배포와 재배포 모두 키를 넣지 않는다", () => {
  for (const [opts, extraEnv] of [[{}, ONE], [EXISTING, onFunction(ONE)], [EXISTING, {}]]) {
    const r = run(setup(), DEPLOY, { ...opts, extraEnv });
    assert.equal(r.status, 0, r.out);
    assert.deepEqual(hubKeys(r.written), {});
  }
});

test("문서 허브: 준 값이 들어가고, 재배포는 입력이 없어도 유지하며, 값을 출력하지 않는다", () => {
  const given = run(setup(), [...DEPLOY, ...NOTICE_ARGS], { extraEnv: { ...ONE, ...HUB } });
  assert.equal(given.status, 0, given.out);
  assert.deepEqual(hubKeys(given.written), HUB);
  assert.equal(given.out.includes(HUB_FN) || given.out.includes(SINCE), false);

  const kept = run(setup(), DEPLOY, { ...EXISTING, extraEnv: onFunction({ ...ONE, ...HUB }) });
  assert.equal(kept.status, 0, kept.out);
  assert.deepEqual(hubKeys(kept.written), HUB);
  assert.equal(kept.out.includes(HUB_FN) || kept.out.includes(SINCE), false);

  const later = run(setup(), DEPLOY, { ...EXISTING, extraEnv: { ...onFunction({ ...ONE, ...HUB }), OAUTH_DOCUMENT_SCOPES_SINCE: "1700000001" } });
  assert.deepEqual(hubKeys(later.written), { ...HUB, OAUTH_DOCUMENT_SCOPES_SINCE: "1700000001" });

  const scopesOnly = run(setup(), DEPLOY, { extraEnv: { ...ONE, OAUTH_DOCUMENT_SCOPES: "on", OAUTH_DOCUMENT_SCOPES_SINCE: SINCE } });
  assert.deepEqual(hubKeys(scopesOnly.written), { OAUTH_DOCUMENT_SCOPES: "on", OAUTH_DOCUMENT_SCOPES_SINCE: SINCE });
});

test("문서 허브: off를 직접 주면 끄고 함수 이름은 남긴다. OAuth를 끌 때도 둘 다 직접 꺼야 한다", () => {
  const off = { OAUTH_DOCUMENT_SCOPES: "off", OHMYAI_DOCUMENT_HUB_TOOLS: "off" };
  for (const oauth of [{}, { OAUTH_MCP_AUTH: "off" }]) {
    const r = run(setup(), DEPLOY, { ...EXISTING, extraEnv: { ...onFunction({ ...ONE, ...HUB }), ...off, ...oauth } });
    assert.equal(r.status, 0, r.out);
    assert.deepEqual(hubKeys(r.written), { OHMYAI_DOCUMENT_HUB_FUNCTION: HUB_FN });
  }
});

test("문서 허브: 빠지거나 틀린 설정은 쓰기 전에 중단하고 값을 출력하지 않는다", () => {
  const { OAUTH_DOCUMENT_SCOPES: _s, OAUTH_DOCUMENT_SCOPES_SINCE: _t, ...noScopes } = HUB;
  const { OAUTH_DOCUMENT_SCOPES_SINCE: _u, ...noSince } = HUB;
  const { OHMYAI_DOCUMENT_HUB_FUNCTION: _f, ...noFunction } = HUB;
  const live = onFunction({ ...ONE, ...HUB });
  const cases = [
    ["함수 이름 없음", { ...ONE, ...noFunction }],
    ["권한 스위치 없음", { ...ONE, ...noScopes }],
    ["권한 스위치만 끔", { ...live, OAUTH_DOCUMENT_SCOPES: "off" }, EXISTING],
    ["OAuth 꺼짐", HUB],
    ["꺼짐에서 켜는데 기준 시각 없음", { ...ONE, ...noSince }],
    ["꺼진 함수에 남은 기준 시각은 다시 쓰지 않음", { ...onFunction({ ...ONE, OAUTH_DOCUMENT_SCOPES_SINCE: SINCE }), ...noSince }, EXISTING],
    ["켜진 함수에 기준 시각 없음", onFunction({ ...ONE, ...noSince }), EXISTING],
    ["기준 시각만 줌", { ...ONE, OAUTH_DOCUMENT_SCOPES_SINCE: SINCE }],
    ["기준 시각을 되돌림", { ...live, OAUTH_DOCUMENT_SCOPES_SINCE: "1699999999" }, EXISTING],
    ...["9999999999", "1700000000000", "170000000", "0700000000", " 1700000000", "secret-value"]
      .map(v => [`기준 시각 ${v}`, { ...ONE, ...HUB, OAUTH_DOCUMENT_SCOPES_SINCE: v }]),
    ["켜 둔 채 OAuth만 끔", { ...live, OAUTH_MCP_AUTH: "off" }, EXISTING],
    ["모르는 설정이 함수에 있음", { ...live, FAKE_VAR_OAUTH_DOCUMENT_EXAMPLE: "secret-value" }, EXISTING],
    ["모르는 설정을 입력함", { ...ONE, OHMYAI_DOCUMENT_HUB_EXAMPLE: "secret-value" }],
    ...["ON", "true", "1", " on", "on\"secret-value"].flatMap(v => [
      [`도구 ${v}`, { ...ONE, ...HUB, OHMYAI_DOCUMENT_HUB_TOOLS: v }],
      [`권한 ${v}`, { ...ONE, ...HUB, OAUTH_DOCUMENT_SCOPES: v }],
    ]),
    ...["secret-value:web", "secret-value:$LATEST", "arn:aws:lambda:x:111122223333:function:secret-value", "a".repeat(65), 'x","secret-value":"y']
      .map(v => [`이름 ${v}`, { ...ONE, ...HUB, OHMYAI_DOCUMENT_HUB_FUNCTION: v }]),
  ];
  for (const command of ["deploy", "check-config"]) {
    for (const [label, extraEnv, opts = {}] of cases) {
      const r = run(setup(), [command, ...DEPLOY.slice(1)], { ...opts, extraEnv });
      assert.notEqual(r.status, 0, `${command} ${label}`);
      // 원래 사유로 거부됐는지 확인한다 (새 동시성 옵션 검사에 걸려 우연히 멈추지 않았다)
      assert.match(r.out, /중단:/);
      assert.doesNotMatch(r.out, /reserved-concurrency/);
      assert.match(r.out, /중단: .*DOCUMENT/, `${command} ${label}`);
      assert.doesNotMatch(r.calls, WRITE, label);
      assert.equal(r.written, null, label);
      assert.equal(r.out.includes("secret-value") || r.out.includes(HUB_FN) || r.out.includes(SINCE), false, label);
    }
  }
});

test("문서 허브: 배포하는 동안 끄거나 바꾼 설정을 옛 값으로 덮지 않고 멈춘다", () => {
  const live = onFunction({ ...ONE, ...HUB });
  const changes = {
    "도구를 끔": "OHMYAI_DOCUMENT_HUB_TOOLS=",
    "권한을 끔": "OAUTH_DOCUMENT_SCOPES=",
    "기준 시각을 올림": "OAUTH_DOCUMENT_SCOPES_SINCE=1700000001",
    "함수 이름을 바꿈": "OHMYAI_DOCUMENT_HUB_FUNCTION=other-hub",
    "모르는 설정이 생김": "OAUTH_DOCUMENT_EXAMPLE=x",
  };
  for (const [label, change] of Object.entries(changes)) {
    // 패키지를 만드는 동안: 아무것도 쓰지 않는다.
    const build = run(setup(), DEPLOY, { ...EXISTING, extraEnv: { ...live, FAKE_CHANGE_AT: "build-running", FAKE_CHANGE: change } });
    assert.notEqual(build.status, 0, label);
    assert.match(build.out, /중단: .*문서 허브 설정이 배포하는 동안 바뀌었/, label);
    assert.doesNotMatch(build.calls, /update-function-/, label);
    // 코드를 올린 뒤 설정을 쓰기 전: 설정은 쓰지 않는다.
    const between = run(setup(), DEPLOY, { ...EXISTING, extraEnv: { ...live, FAKE_CHANGE_AT: "wait function-updated", FAKE_CHANGE: change } });
    assert.notEqual(between.status, 0, label);
    assert.match(between.out, /중단: .*문서 허브 설정이 배포하는 동안 바뀌었/, label);
    assert.doesNotMatch(between.calls, /update-function-configuration/, label);
    for (const r of [build, between]) assert.equal(/1700000001|other-hub/.test(r.out), false, label);
  }
  // 직접 준 값으로 배포해도 같다.
  const input = run(setup(), DEPLOY, { ...EXISTING, extraEnv: { ...live, ...HUB, FAKE_CHANGE_AT: "build-running", FAKE_CHANGE: "OHMYAI_DOCUMENT_HUB_TOOLS=" } });
  assert.doesNotMatch(input.calls, /update-function-/);
});

test("문서 허브: 마지막 확인과 쓰기 사이에 바뀌면 AWS가 쓰기를 거부하고 배포가 멈춘다", () => {
  for (const at of ["lambda update-function-code", "lambda update-function-configuration"]) {
    const ctx = setup();
    const r = run(ctx, DEPLOY, { ...EXISTING, extraEnv: { ...onFunction({ ...ONE, ...HUB }), FAKE_CHANGE_AT: at, FAKE_CHANGE: "OHMYAI_DOCUMENT_HUB_TOOLS=" } });
    assert.notEqual(r.status, 0, at);
    // 원래 사유로 거부됐는지 확인한다 (새 동시성 옵션 검사에 걸려 우연히 멈추지 않았다)
    assert.match(r.out, /중단:/);
    assert.doesNotMatch(r.out, /reserved-concurrency/);
    assert.match(r.out, /중단: .*그 사이 바뀌었/, at);
    assert.equal(fs.existsSync(path.join(ctx.state, "fn-env.json")), false, `${at}: 설정을 덮었다`);
  }
});

test("문서 허브: 허용 호스트를 맞추는 두 번째 쓰기도 바뀐 설정을 덮지 않는다", () => {
  for (const [opts, extraEnv] of [[{}, { ...ONE, ...HUB }], [EXISTING, onFunction({ ...ONE, ...HUB })]]) {
    // 바뀌지 않으면 끝까지 간다. 새 함수에서 도구를 켜므로 확인 기록이 필요하다.
    const args = opts === EXISTING ? DEPLOY : [...DEPLOY, ...NOTICE_ARGS];
    const fine = run(setup(), args, { ...opts, extraEnv });
    assert.equal(fine.status, 0, fine.out);
    assert.deepEqual(hubKeys(fine.written), HUB);
    const ctx = setup();
    const r = run(ctx, args, { ...opts, extraEnv: { ...extraEnv, FAKE_CHANGE_AT: "lambda add-permission", FAKE_CHANGE: "OAUTH_DOCUMENT_SCOPES_SINCE=1700000001" } });
    assert.notEqual(r.status, 0);
    // 원래 사유로 거부됐는지 확인한다 (새 동시성 옵션 검사에 걸려 우연히 멈추지 않았다)
    assert.match(r.out, /중단:/);
    assert.doesNotMatch(r.out, /reserved-concurrency/);
    assert.match(r.out, /중단: .*문서 허브 설정이 배포하는 동안 바뀌었/);
    const writes = r.calls.split("\n").filter(c => /--environment/.test(c));
    assert.equal(writes.length, 1, "두 번째 설정 쓰기가 없어야 한다");
  }
});

test("문서 허브: README의 비교 명령은 값을 출력하지 않고 같음, 다름, 없음, 읽지 못함을 구분한다", () => {
  const readme = fs.readFileSync(path.join(ROOT, "server", "deploy", "README.md"), "utf8");
  const snippet = /```bash\n([^`]*doc_var\(\)[^`]*)```/.exec(readme)[1];
  const compare = (oauth, mcp) => {
    const { dir, bin } = setup();
    fs.writeFileSync(path.join(bin, "aws"), `#!/usr/bin/env bash
key="$4_\${6##*.}"
v="$(printenv "$key")" || { echo None; exit 0; }
[ "$v" != fail ] || exit 1
echo "$v"
`, { mode: 0o755 });
    const vars = (fn, values) => Object.fromEntries(Object.entries(values).map(([k, v]) => [`${fn}_${k}`, v]));
    const env = { PATH: `${bin}:${process.env.PATH}`, HOME: dir, OAUTH_FUNCTION: "o", MCP_FUNCTION: "m", ...vars("o", oauth), ...vars("m", mcp) };
    return spawnSync("bash", ["-c", snippet], { env, encoding: "utf8" }).stdout;
  };
  const on = { OAUTH_DOCUMENT_SCOPES: "on", OAUTH_DOCUMENT_SCOPES_SINCE: SINCE };
  const lines = (a, b, c = "없음") => `OAUTH_DOCUMENT_SCOPES: ${a}\nOAUTH_DOCUMENT_SCOPES_SINCE: ${b}\nOHMYAI_DOCUMENT_HUB_ACCOUNT_HASHES: ${c}\n`;
  assert.equal(compare(on, on), lines("같음", "같음"));
  assert.equal(compare(on, { ...on, OAUTH_DOCUMENT_SCOPES_SINCE: "1700000001" }), lines("같음", "다름"));
  assert.equal(compare(on, {}), lines("다름", "다름"));
  assert.equal(compare({}, {}), lines("없음", "없음"));
  assert.equal(compare(on, { ...on, OAUTH_DOCUMENT_SCOPES_SINCE: "fail" }), lines("같음", "읽지 못함"));
  const withList = (v) => ({ ...on, OHMYAI_DOCUMENT_HUB_ACCOUNT_HASHES: v });
  assert.equal(compare(withList("a".repeat(64)), withList("a".repeat(64))), lines("같음", "같음", "같음"));
  assert.equal(compare(withList("a".repeat(64)), withList("b".repeat(64))), lines("같음", "같음", "다름"));
});

test("ON 필수값 누락: 값 4개 중 하나가 없으면 AWS 쓰기 전에 중단한다 (플래그 누락은 꺼짐이다)", () => {
  for (const omit of Object.keys(ONE).filter(k => k !== "OAUTH_MCP_AUTH")) {
    const ctx = setup();
    const extra = { ...ONE };
    delete extra[omit];
    const r = run(ctx, DEPLOY, { extraEnv: extra });
    assert.notEqual(r.status, 0, `${omit} 누락인데 성공했다`);
    // 원래 사유로 거부됐는지 확인한다 (새 동시성 옵션 검사에 걸려 우연히 멈추지 않았다)
    assert.match(r.out, /중단:/);
    assert.doesNotMatch(r.out, /reserved-concurrency/);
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
    // 원래 사유로 거부됐는지 확인한다 (새 동시성 옵션 검사에 걸려 우연히 멈추지 않았다)
    assert.match(r.out, /중단:/);
    assert.doesNotMatch(r.out, /reserved-concurrency/);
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
  // 원래 사유로 거부됐는지 확인한다 (새 동시성 옵션 검사에 걸려 우연히 멈추지 않았다)
  assert.match(r.out, /중단:/);
  assert.doesNotMatch(r.out, /reserved-concurrency/);
  assert.doesNotMatch(r.calls, WRITE);
  assert.doesNotMatch(r.calls, IAM_WRITE);
});

test("ON 함수 이름 기본값: --name 없이 켜면 중단한다 (기본값 없음)", () => {
  const ctx = setup();
  const r = run(ctx, ["deploy", "--account", ACCOUNT, "--role-arn", ROLE_ARN], { extraEnv: ONE });
  assert.notEqual(r.status, 0);
  // 원래 사유로 거부됐는지 확인한다 (새 동시성 옵션 검사에 걸려 우연히 멈추지 않았다)
  assert.match(r.out, /중단:/);
  assert.doesNotMatch(r.out, /reserved-concurrency/);
  assert.doesNotMatch(r.calls, WRITE);
});

test("--role-arn 계정이 --account와 다르면 AWS를 부르기 전에 중단한다", () => {
  const ctx = setup();
  const wrong = `arn:aws:iam::999999999999:role/${NAME}`;
  const r = run(ctx, ["deploy", "--account", ACCOUNT, "--name", NAME, "--role-arn", wrong], { extraEnv: ONE });
  assert.notEqual(r.status, 0);
  // 원래 사유로 거부됐는지 확인한다 (새 동시성 옵션 검사에 걸려 우연히 멈추지 않았다)
  assert.match(r.out, /중단:/);
  assert.doesNotMatch(r.out, /reserved-concurrency/);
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
  // 원래 사유로 거부됐는지 확인한다 (새 동시성 옵션 검사에 걸려 우연히 멈추지 않았다)
  assert.match(r.out, /중단:/);
  assert.doesNotMatch(r.out, /reserved-concurrency/);
  assert.doesNotMatch(r.calls, WRITE);
  assert.doesNotMatch(r.calls, IAM_WRITE);
});

// RPL-446: Owner 배포 경로 차단 3건(B1·B2·B3)의 FAIL→PASS 시험.
const TF_LOG = { FAKE_LG_EXISTS: "1", FAKE_LOG_TF: "1" };

test("B1 FAIL→PASS: OAuth 모드에서 Terraform 소유 로그 그룹(RanikunRuntime 태그)을 허용하고 보관 기간은 건드리지 않는다", () => {
  const ctx = setup();
  const r = run(ctx, DEPLOY, { extraEnv: { ...ONE, ...TF_LOG } });
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /인프라 소유 로그 그룹/);
  assert.doesNotMatch(r.calls, /CALL .* logs create-log-group/, "기존 로그 그룹을 새로 만들면 안 된다");
  assert.doesNotMatch(r.calls, /CALL .* logs put-retention-policy/, "인프라 소유 로그 그룹의 보관 기간을 바꾸면 안 된다");
  assert.match(r.calls, /CALL .* create-function /, "함수 생성 경로까지 가야 한다");
});

test("B1 경계: 같은 TF 로그 그룹이라도 태그 값이 다르면 OAuth 모드에서도 거부한다 (쓰기 전 중단)", () => {
  const ctx = setup();
  const r = run(ctx, DEPLOY, { extraEnv: { ...ONE, ...TF_LOG, FAKE_LOG_TF_VALUE: "other-runtime" } });
  assert.notEqual(r.status, 0);
  // 원래 사유로 거부됐는지 확인한다 (새 동시성 옵션 검사에 걸려 우연히 멈추지 않았다)
  assert.match(r.out, /중단:/);
  assert.doesNotMatch(r.out, /reserved-concurrency/);
  assert.doesNotMatch(r.calls, WRITE);
  assert.doesNotMatch(r.calls, IAM_WRITE);
});

test("B1 경계: OAuth를 끈 기본 경로는 TF 소유 로그 그룹을 여전히 거부한다 (쓰기 전 중단)", () => {
  const ctx = setup();
  const r = run(ctx, ["deploy", "--account", ACCOUNT, "--name", NAME], { extraEnv: TF_LOG });
  assert.notEqual(r.status, 0);
  // 원래 사유로 거부됐는지 확인한다 (새 동시성 옵션 검사에 걸려 우연히 멈추지 않았다)
  assert.match(r.out, /중단:/);
  assert.doesNotMatch(r.out, /reserved-concurrency/);
  assert.match(r.out, /이 스크립트가 만든 리소스가 아닙니다/);
  assert.doesNotMatch(r.calls, WRITE);
  assert.doesNotMatch(r.calls, IAM_WRITE);
});

const NO_URL_DEPLOY = ["deploy", "--account", ACCOUNT, "--name", NAME, "--no-function-url", "--allowed-hosts", API_HOST];

test("B2 FAIL→PASS: --no-function-url이면 Function URL·공개 호출 권한을 만들지 않는다", () => {
  const ctx = setup();
  const r = run(ctx, NO_URL_DEPLOY);
  assert.equal(r.status, 0, r.out);
  assert.doesNotMatch(r.calls, /CALL .* lambda create-function-url-config/, "URL 설정을 만들면 안 된다");
  assert.doesNotMatch(r.calls, /CALL .* lambda add-permission/, "공개 호출 권한을 추가하면 안 된다");
  assert.match(r.out, /Function URL 생략/);
  assert.match(r.calls, /CALL .* create-function /, "함수 생성은 그대로 한다");
});

test("B2 기본 경로: --no-function-url을 주지 않으면 URL과 공개 권한을 그대로 만든다", () => {
  const ctx = setup();
  const r = run(ctx, ["deploy", "--account", ACCOUNT, "--name", NAME]);
  assert.equal(r.status, 0, r.out);
  assert.match(r.calls, /CALL .* lambda create-function-url-config/);
  assert.match(r.calls, /CALL .* lambda add-permission/);
});

test("B2/B3: --no-function-url에 허용 호스트가 없으면 쓰기 전에 중단한다", () => {
  const ctx = setup();
  const r = run(ctx, ["deploy", "--account", ACCOUNT, "--name", NAME, "--no-function-url"]);
  assert.notEqual(r.status, 0);
  // 원래 사유로 거부됐는지 확인한다 (새 동시성 옵션 검사에 걸려 우연히 멈추지 않았다)
  assert.match(r.out, /중단:/);
  assert.doesNotMatch(r.out, /reserved-concurrency/);
  assert.doesNotMatch(r.calls, WRITE);
  assert.doesNotMatch(r.calls, IAM_WRITE);
  assert.equal(r.written, null);
});

test("B2: --no-function-url인데 Function URL이 이미 있으면 쓰기 전에 중단한다 (공개 URL 방치 금지)", () => {
  const ctx = setup();
  const r = run(ctx, NO_URL_DEPLOY, { url: 1 });
  assert.notEqual(r.status, 0);
  // 원래 사유로 거부됐는지 확인한다 (새 동시성 옵션 검사에 걸려 우연히 멈추지 않았다)
  assert.match(r.out, /중단:/);
  assert.doesNotMatch(r.out, /reserved-concurrency/);
  assert.doesNotMatch(r.calls, WRITE);
  assert.doesNotMatch(r.calls, IAM_WRITE);
  assert.equal(r.written, null);
});

test("B2/B3 값 검사: 허용 호스트 형식이 틀리면 쓰기 전에 중단하고 값을 출력하지 않는다", () => {
  const ctx = setup();
  const bad = "bad host;drop";
  const r = run(ctx, ["deploy", "--account", ACCOUNT, "--name", NAME, "--allowed-hosts", bad]);
  assert.notEqual(r.status, 0);
  // 원래 사유로 거부됐는지 확인한다 (새 동시성 옵션 검사에 걸려 우연히 멈추지 않았다)
  assert.match(r.out, /중단:/);
  assert.doesNotMatch(r.out, /reserved-concurrency/);
  assert.doesNotMatch(r.calls, WRITE);
  assert.equal(r.out.includes(bad), false, "오류 문구에 입력 값이 나오면 안 된다");
});

test("B3 FAIL→PASS: 허용 호스트 입력이 있으면 Function URL 호스트로 덮어쓰지 않는다", () => {
  const ctx = setup();
  const r = run(ctx, ["deploy", "--account", ACCOUNT, "--name", NAME, "--allowed-hosts", API_HOST]);
  assert.equal(r.status, 0, r.out);
  assert.equal(r.written.REMOTE_HARNESS_ALLOWED_HOSTS, API_HOST, "입력 호스트가 허용 목록이어야 한다");
  assert.doesNotMatch(r.calls, /CALL .* update-function-configuration/, "입력 값이 이미 들어갔으니 URL 호스트로 다시 쓰지 않는다");
});

test("B3 FAIL→PASS: 허용 호스트 입력(환경변수)도 같은 결과를 낸다 (URL 생략 모드)", () => {
  const ctx = setup();
  const r = run(ctx, ["deploy", "--account", ACCOUNT, "--name", NAME, "--no-function-url"], { extraEnv: { LAMBDA_PILOT_ALLOWED_HOSTS: API_HOST } });
  assert.equal(r.status, 0, r.out);
  assert.equal(r.written.REMOTE_HARNESS_ALLOWED_HOSTS, API_HOST);
});

test("B2 보강: --no-function-url인데 이전 공개 호출 권한이 남아 있으면 쓰기 전에 중단한다 (RPL-446 MINOR)", () => {
  const ctx = setup();
  const r = run(ctx, NO_URL_DEPLOY, { extraEnv: { FAKE_PERM: "1" } });
  assert.notEqual(r.status, 0);
  // 원래 사유로 거부됐는지 확인한다 (새 동시성 옵션 검사에 걸려 우연히 멈추지 않았다)
  assert.match(r.out, /중단:/);
  assert.doesNotMatch(r.out, /reserved-concurrency/);
  assert.doesNotMatch(r.calls, WRITE);
  assert.doesNotMatch(r.calls, IAM_WRITE);
  assert.equal(r.written, null);
});

test("B3 보강: 허용 호스트 입력은 소문자로 정규화해 쓴다 (RPL-446 MINOR)", () => {
  const ctx = setup();
  const r = run(ctx, ["deploy", "--account", ACCOUNT, "--name", NAME, "--no-function-url", "--allowed-hosts", "MCP.Devai.Example.INVALID"]);
  assert.equal(r.status, 0, r.out);
  assert.equal(r.written.REMOTE_HARNESS_ALLOWED_HOSTS, "mcp.devai.example.invalid");
});

// 문서 도구 처음 켜기 전 개인정보 안내 확인 기록 (RPL-633). 사람의 확인 기록이며 법률 적합성을 보증하지 않는다.
const NOTICE_OK = "2000-01-01";
const NOTICE_ARGS = ["--document-notice-date", NOTICE_OK];
const todayUtc = (offsetDays = 0) => new Date(Date.now() + offsetDays * 86_400_000).toISOString().slice(0, 10);
const OFF_HUB = { OAUTH_DOCUMENT_SCOPES: "on", OAUTH_DOCUMENT_SCOPES_SINCE: SINCE, OHMYAI_DOCUMENT_HUB_TOOLS: "off", OHMYAI_DOCUMENT_HUB_FUNCTION: HUB_FN };
// 꺼진 함수를 켠다. 새 함수는 처음부터 켠다. 두 경우 모두 확인 기록이 필요하다.
const TURN_ON = [
  ["새 함수", {}, { ...ONE, ...HUB }],
  ["꺼진 함수", EXISTING, { ...onFunction({ ...ONE, ...OFF_HUB }), OHMYAI_DOCUMENT_HUB_TOOLS: "on", OHMYAI_DOCUMENT_HUB_ACCOUNT_HASHES: HUB_ACCOUNTS }],
];

// 허용 계정 목록 검사(RPL-633). 도구를 켤 때 목록이 없거나 틀리면 AWS를 바꾸기 전에 멈춘다. 로그에는 개수만 적는다.
test("문서 허브 목록: 도구를 켤 때 목록이 없거나 틀리면 AWS를 바꾸기 전에 멈춘다", () => {
  const bad = [undefined, "", "all", "a".repeat(64) + ",zz", "A".repeat(64), "a".repeat(63)];
  for (const value of bad) {
    const env = { ...ONE, ...HUB, OHMYAI_DOCUMENT_HUB_ACCOUNT_HASHES: value };
    if (value === undefined) delete env.OHMYAI_DOCUMENT_HUB_ACCOUNT_HASHES;
    const r = run(setup(), [...DEPLOY, ...NOTICE_ARGS], { extraEnv: env });
    assert.notEqual(r.status, 0, JSON.stringify(value));
    assert.match(r.out, /중단:.*ACCOUNT_HASHES/, JSON.stringify(value));
    assert.doesNotMatch(r.calls, WRITE, JSON.stringify(value));
    assert.equal(r.out.includes(String(value ?? "")) && String(value ?? "").length > 0, false, "값을 출력하지 않는다");
  }
});

test("문서 허브 목록: 개수만 적고, 재배포는 함수의 목록을 그대로 둔다", () => {
  const r = run(setup(), [...DEPLOY, ...NOTICE_ARGS], { extraEnv: { ...ONE, ...HUB } });
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /문서 허브: 허용 계정 2개/);
  assert.equal(r.out.includes(HUB_ACCOUNTS), false);
  const kept = run(setup(), DEPLOY, { ...EXISTING, extraEnv: onFunction({ ...ONE, ...HUB }) });
  assert.equal(kept.written.OHMYAI_DOCUMENT_HUB_ACCOUNT_HASHES, HUB_ACCOUNTS);
});

test("문서 도구 켜기: 확인 기록이 없거나 형식이 틀리면 AWS를 바꾸기 전에 멈춘다", () => {
  const bad = [[], ["--document-notice-date", ""], ["--document-notice-date", "2026-13-01"], ["--document-notice-date", "2026-02-30"],
    ["--document-notice-date", "2999-01-01"], ["--document-notice-date", "20260101"], ["--document-notice-date", "2000-1-1"],
    ["--document-notice-date", "secret-value"], ["--document-notice-date", todayUtc(1)]];
  for (const [label, opts, extraEnv] of TURN_ON) {
    for (const extra of bad) {
      for (const command of ["deploy", "check-config"]) {
        const r = run(setup(), [command, ...DEPLOY.slice(1), ...extra], { ...opts, extraEnv });
        const tag = `${command} ${label} ${extra.join(" ")}`;
        assert.notEqual(r.status, 0, tag);
        // 원래 사유로 거부됐는지 확인한다 (새 동시성 옵션 검사에 걸려 우연히 멈추지 않았다)
        assert.match(r.out, /중단:/);
        assert.doesNotMatch(r.out, /reserved-concurrency/);
        assert.match(r.out, /중단: .*--document-notice-date|중단: .*notice|중단: .*시행일/, tag);
        assert.doesNotMatch(r.calls, WRITE, tag);
        assert.equal(r.written, null, tag);
        assert.equal(r.out.includes("secret-value"), false, tag);
      }
    }
  }
});

test("문서 도구 켜기: 형식이 맞는 확인 기록이면 진행하고, 끄기·재배포·스위치 없는 배포는 확인 기록 없이 그대로 간다", () => {
  for (const notice of [NOTICE_OK, todayUtc()]) {
    for (const [, opts, extraEnv] of TURN_ON) {
      const r = run(setup(), [...DEPLOY, "--document-notice-date", notice], { ...opts, extraEnv });
      assert.equal(r.status, 0, r.out);
      assert.deepEqual(hubKeys(r.written), HUB);
    }
  }
  // 재배포: 이미 켜져 있으면 확인 기록이 필요 없다.
  const again = run(setup(), DEPLOY, { ...EXISTING, extraEnv: onFunction({ ...ONE, ...HUB }) });
  assert.equal(again.status, 0, again.out);
  assert.deepEqual(hubKeys(again.written), HUB);
  // 끄기: 확인 기록 없이 된다.
  const off = run(setup(), DEPLOY, { ...EXISTING, extraEnv: { ...onFunction({ ...ONE, ...HUB }), OAUTH_DOCUMENT_SCOPES: "off", OHMYAI_DOCUMENT_HUB_TOOLS: "off" } });
  assert.equal(off.status, 0, off.out);
  assert.deepEqual(hubKeys(off.written), { OHMYAI_DOCUMENT_HUB_FUNCTION: HUB_FN });
  // 스위치를 쓰지 않는 배포: 확인 기록 없이 된다.
  const plain = run(setup(), DEPLOY, { extraEnv: ONE });
  assert.equal(plain.status, 0, plain.out);
  assert.deepEqual(hubKeys(plain.written), {});
  // 같은 입력에서 확인 기록만 빼면 막힌다.
  const missing = run(setup(), DEPLOY, { extraEnv: { ...ONE, ...HUB } });
  assert.notEqual(missing.status, 0, missing.out);
  assert.doesNotMatch(missing.calls, WRITE);
});

// 이미 켜진 판정(RPL-633 후속): 도구 스위치·문서 권한·함수 이름이 모두 현재 함수와 같을 때만 확인 기록을 면제한다.
test("문서 도구 재배포: 함수 이름을 바꾸면 이미 켜진 것으로 보지 않아 확인 기록을 요구한다", () => {
  const current = onFunction({ ...ONE, ...HUB });
  const renamed = { OHMYAI_DOCUMENT_HUB_FUNCTION: "example-other-hub" };
  const refused = run(setup(), DEPLOY, { ...EXISTING, extraEnv: { ...current, ...renamed } });
  assert.notEqual(refused.status, 0, refused.out);
  assert.match(refused.out, /중단: .*--document-notice-date/);
  assert.doesNotMatch(refused.calls, WRITE);
  const ok = run(setup(), [...DEPLOY, ...NOTICE_ARGS], { ...EXISTING, extraEnv: { ...current, ...renamed } });
  assert.equal(ok.status, 0, ok.out);
  // 같은 함수 이름의 재배포는 확인 기록 없이 된다 (면제는 그대로).
  const same = run(setup(), DEPLOY, { ...EXISTING, extraEnv: current });
  assert.equal(same.status, 0, same.out);
});

// 날짜 확인은 date -d(GNU 전용)에 기대지 않는다. BSD date처럼 -d를 거부하는 date에서도 오늘 UTC 날짜를 받아야 한다.
test("개인정보 안내 날짜 확인: date -d를 거부하는 date에서도 오늘(UTC)은 통과하고 미래·잘못된 날짜는 막힌다", () => {
  const ctx = setup();
  const realDate = spawnSync("bash", ["-c", "command -v date"], { encoding: "utf8" }).stdout.trim();
  fs.writeFileSync(path.join(ctx.bin, "date"), `#!/usr/bin/env bash\nfor a in "$@"; do [ "$a" = -d ] && exit 1; done\nexec ${realDate} "$@"\n`, { mode: 0o755 });
  const check = (value) => spawnSync("bash", ["-c", 'source "$1"; document_notice_ok "$2" && echo OK || echo NO', "x", path.join(ROOT, "server", "deploy", "document-notice-check.sh"), value], {
    env: { PATH: `${ctx.bin}:${process.env.PATH}` }, encoding: "utf8",
  }).stdout.trim();
  assert.equal(check(todayUtc()), "OK");
  assert.equal(check(todayUtc(-1)), "OK");
  assert.equal(check(todayUtc(1)), "NO");
  assert.equal(check("2026-02-30"), "NO");
  assert.equal(check("2026-1-1"), "NO");
});

// OAuth 모드에서 로그 그룹을 새로 만들면 보관 기간을 14일로 맞춘다 (OAuth 배포 스크립트와 같은 기준). MCP 모드는 7일 그대로다 (RPL-647 후속).
test("로그 그룹을 새로 만들 때 OAuth 모드는 보관 14일, MCP 모드는 7일을 쓴다", () => {
  const oauthRun = run(setup(), DEPLOY, { extraEnv: ONE });
  assert.equal(oauthRun.status, 0, oauthRun.out);
  assert.match(oauthRun.calls, /logs put-retention-policy .*--retention-in-days 14\b/);
  assert.doesNotMatch(oauthRun.calls, /logs put-retention-policy .*--retention-in-days 7\b/);
  const mcpRun = run(setup(), DEPLOY, { extraEnv: {} });
  assert.equal(mcpRun.status, 0, mcpRun.out);
  assert.match(mcpRun.calls, /logs put-retention-policy .*--retention-in-days 7\b/);
});

// 확인 날짜 거부 메시지는 기준이 UTC임을 밝힌다 (RPL-633 후속).
test("문서 도구 확인 날짜가 미래이면 거부 메시지가 기준이 UTC라고 밝힌다", () => {
  const r = run(setup(), [...DEPLOY, "--document-notice-date", todayUtc(1)], { extraEnv: { ...ONE, ...HUB } });
  assert.notEqual(r.status, 0, r.out);
  // 원래 사유로 거부됐는지 확인한다 (새 동시성 옵션 검사에 걸려 우연히 멈추지 않았다)
  assert.match(r.out, /중단:/);
  assert.doesNotMatch(r.out, /reserved-concurrency/);
  assert.match(r.out, /중단: .*UTC/);
});

// 셸에서 준 OAUTH_DOCUMENT_NOTICE_DATE는 함수 환경의 "모르는 설정"이 아니다. 함수 환경에 이 이름이 있으면 여전히 막는다 (PR 840 MINOR 1).
test("셸에 OAUTH_DOCUMENT_NOTICE_DATE가 있어도 문서 기능을 안 쓰는 배포와 끄기는 된다 (함수 환경에 있으면 막는다)", () => {
  const plain = run(setup(), DEPLOY, { ...EXISTING, extraEnv: { ...ONE, OAUTH_DOCUMENT_NOTICE_DATE: NOTICE_OK } });
  assert.equal(plain.status, 0, plain.out);
  assert.deepEqual(hubKeys(plain.written), {});
  const off = run(setup(), DEPLOY, { ...EXISTING, extraEnv: { ...onFunction({ ...ONE, ...HUB }), OAUTH_DOCUMENT_SCOPES: "off", OHMYAI_DOCUMENT_HUB_TOOLS: "off", OAUTH_DOCUMENT_NOTICE_DATE: NOTICE_OK } });
  assert.equal(off.status, 0, off.out);
  assert.deepEqual(hubKeys(off.written), { OHMYAI_DOCUMENT_HUB_FUNCTION: HUB_FN });
  const stored = run(setup(), DEPLOY, { ...EXISTING, extraEnv: onFunction({ ...ONE, ...HUB, OAUTH_DOCUMENT_NOTICE_DATE: NOTICE_OK }) });
  assert.notEqual(stored.status, 0, stored.out);
  assert.match(stored.out, /모르는 문서 허브 설정/);
  assert.doesNotMatch(stored.calls, WRITE);
});

// 이미 켜짐 면제 (PR 840 MINOR 2, MCP): 함수에 OAuth 모드가 켜져 있고 기준 시각이 올바를 때만 면제한다.
test("문서 도구 재배포: 함수에 OAuth 모드가 없거나 기준 시각이 깨졌으면 이미 켜진 것으로 보지 않아 확인 기록을 요구한다", () => {
  const noOauth = run(setup(), DEPLOY, { ...EXISTING, extraEnv: { ...onFunction({ ...HUB }), ...ONE, ...HUB } });
  assert.notEqual(noOauth.status, 0, noOauth.out);
  assert.match(noOauth.out, /--document-notice-date/);
  assert.doesNotMatch(noOauth.calls, WRITE);
  const brokenSince = run(setup(), DEPLOY, { ...EXISTING, extraEnv: { ...onFunction({ ...ONE, ...HUB, OAUTH_DOCUMENT_SCOPES_SINCE: "broken" }), ...ONE, ...HUB } });
  assert.notEqual(brokenSince.status, 0, brokenSince.out);
  assert.match(brokenSince.out, /--document-notice-date/);
  assert.doesNotMatch(brokenSince.calls, WRITE);
  const same = run(setup(), DEPLOY, { ...EXISTING, extraEnv: onFunction({ ...ONE, ...HUB }) });
  assert.equal(same.status, 0, same.out);
});

// 기존 로그 그룹의 보관 기간은 배포마다 다시 쓰지 않는다 (PR 840 MINOR 3). 보관 기간이 없는 자기 소유 그룹만 설정한다.
test("기존 로그 그룹에 보관 기간이 있으면 OAuth 모드도 MCP 모드도 바꾸지 않는다", () => {
  const oauthRun = run(setup(), DEPLOY, { extraEnv: { ...ONE, FAKE_LG_EXISTS: "1", FAKE_LOG_RET_DAYS: "14" } });
  assert.equal(oauthRun.status, 0, oauthRun.out);
  assert.doesNotMatch(oauthRun.calls, /logs put-retention-policy/);
  const mcpRun = run(setup(), DEPLOY, { extraEnv: { FAKE_LG_EXISTS: "1", FAKE_LOG_RET_DAYS: "14" } });
  assert.equal(mcpRun.status, 0, mcpRun.out);
  assert.doesNotMatch(mcpRun.calls, /logs put-retention-policy/);
});
test("기존 자기 소유 로그 그룹에 보관 기간이 없으면(만들다 실패한 뒤) 다시 배포할 때 OAuth 모드는 14일을 설정한다", () => {
  const r = run(setup(), DEPLOY, { extraEnv: { ...ONE, FAKE_LG_EXISTS: "1", FAKE_LOG_RET_DAYS: "" } });
  assert.equal(r.status, 0, r.out);
  assert.match(r.calls, /logs put-retention-policy .*--retention-in-days 14\b/);
});

// RPL-545: 옵션을 빠뜨린 재배포가 공개 Function URL·공개 호출 권한을 새로 만들거나 허용 호스트를 덮어쓰지 못하게
// 쓰기 전에 막는다. 대상은 이미 있는 함수이고, OAuth가 켜져 있거나 이번에 켜지며, 허용 호스트에 Function URL이 아닌 호스트가 있는 경우다.
const SID_URL = "pilot-public-url";          // PERMISSION_SID (lambda:InvokeFunctionUrl)
const SID_INVOKE = "pilot-invoke-via-url";   // PERMISSION_SID_INVOKE (lambda:InvokeFunction)
const BOTH_PERMS = SID_URL + "," + SID_INVOKE;
const CUSTOM_EXISTING = onFunction({ ...ONE, REMOTE_HARNESS_PILOT_TOKEN: EXISTING_TOKEN, REMOTE_HARNESS_ALLOWED_HOSTS: API_HOST });
const DEPLOY_CMD = ["deploy", "--account", ACCOUNT, "--name", NAME, "--role-arn", ROLE_ARN];
const CHECK_CMD = ["check-config", "--account", ACCOUNT, "--name", NAME, "--role-arn", ROLE_ARN];
const HOSTS_ARG = ["--allowed-hosts", API_HOST];
const NOURL_ARG = ["--no-function-url"];

function assertRefused(r) {
  assert.notEqual(r.status, 0, r.out);
  assert.match(r.out, /중단:/);
  assert.match(r.out, /아무것도 바꾸지 않았습니다/);
  assert.equal(r.out.includes(API_HOST), false, "오류 문구에 허용 호스트 값이 나오면 안 된다");
  assert.equal(r.out.includes(MCP_HOST), false, "오류 문구에 Function URL 호스트 값이 나오면 안 된다");
  assert.doesNotMatch(r.calls, WRITE, "쓰기 호출이 0건이어야 한다");
  assert.doesNotMatch(r.calls, IAM_WRITE, "IAM 쓰기 호출이 0건이어야 한다");
  assert.equal(r.written, null, "환경 파일을 AWS에 넘기면 안 된다");
}

function assertPassed(r) {
  assert.equal(r.status, 0, r.out);
  assert.doesNotMatch(r.out, /중단:/);
}

// 7개 상태표 (RPL-545). url: Function URL 유무, perms: 남아 있는 공개 호출 권한 Sid, extra: 준 옵션.
// why: 거부 사유 문구가 가리키는 옵션 이름 (거부가 그 사유로 멈췄는지 확인한다).
const STATES = [
  { id: "1", label: "URL 없음, 옵션 없음", url: 0, perms: [], extra: [], pass: false, why: /--no-function-url/ },
  { id: "2", label: "URL 없음, --allowed-hosts만", url: 0, perms: [], extra: HOSTS_ARG, pass: false, why: /--no-function-url/ },
  { id: "3", label: "URL 없음, --no-function-url만", url: 0, perms: [], extra: NOURL_ARG, pass: false, why: /--allowed-hosts/ },
  { id: "4", label: "URL 없음, 둘 다, 남은 공개 권한 없음", url: 0, perms: [], extra: [...NOURL_ARG, ...HOSTS_ARG], pass: true },
  { id: "5", label: "URL 있음, --allowed-hosts 없음", url: 1, perms: [SID_URL, SID_INVOKE], extra: [], pass: false, why: /--allowed-hosts/ },
  { id: "6", label: "URL 있음, 공개 권한 둘 다, --allowed-hosts만", url: 1, perms: [SID_URL, SID_INVOKE], extra: HOSTS_ARG, pass: true },
  { id: "7a", label: "URL 있음, 공개 권한 전부 없음, --allowed-hosts만", url: 1, perms: [], extra: HOSTS_ARG, pass: false, why: /공개 호출 권한/ },
  { id: "7b", label: "URL 있음, 공개 권한 URL 호출 쪽만 있음, --allowed-hosts만", url: 1, perms: [SID_URL], extra: HOSTS_ARG, pass: false, why: /공개 호출 권한/ },
  { id: "7c", label: "URL 있음, 공개 권한 함수 호출 쪽만 있음, --allowed-hosts만", url: 1, perms: [SID_INVOKE], extra: HOSTS_ARG, pass: false, why: /공개 호출 권한/ },
];

for (const st of STATES) {
  for (const [cmdName, base] of [["deploy", DEPLOY_CMD], ["check-config", CHECK_CMD]]) {
    test("RPL-545 상태 " + st.id + " (" + cmdName + "): " + st.label + " → " + (st.pass ? "통과" : "쓰기 전 거부"), () => {
      const r = run(setup(), [...base, ...st.extra], { fnExists: 1, url: st.url, extraEnv: { ...CUSTOM_EXISTING, FAKE_PERM_SIDS: st.perms.join(",") } });
      if (!st.pass) {
        assertRefused(r);
        assert.match(r.out, st.why);
        return;
      }
      assertPassed(r);
      if (cmdName === "check-config") {
        assert.doesNotMatch(r.calls, WRITE, "check-config는 AWS를 쓰지 않는다");
        return;
      }
      // 허용 호스트: 입력한 값을 그대로 쓴다 (Function URL 호스트로 덮어쓰지 않는다).
      assert.equal(r.written.REMOTE_HARNESS_ALLOWED_HOSTS, API_HOST, "허용 호스트는 입력 값이어야 한다");
      assert.doesNotMatch(r.calls, /CALL .* lambda create-function-url-config/, "이미 있는 URL을 새로 만들면 안 된다");
      // 공개 호출 권한: 상태 4는 URL도 권한도 만들지 않는다. 상태 6은 있던 권한 위에서만 진행한다.
      if (st.id === "4") assert.doesNotMatch(r.calls, /CALL .* lambda add-permission/, "공개 호출 권한을 만들면 안 된다");
    });
  }
}

test("RPL-545 OAuth off 명시: 켜져 있던 함수를 끄면서 옵션 없이 재배포하면 거부한다 (현재 상태 기준)", () => {
  const r = run(setup(), DEPLOY_CMD, { fnExists: 1, url: 1, extraEnv: { ...CUSTOM_EXISTING, OAUTH_MCP_AUTH: "off", FAKE_PERM_SIDS: BOTH_PERMS } });
  assertRefused(r);
  assert.match(r.out, /--allowed-hosts/);
});

test("RPL-545 OAuth off 명시: 같은 상태에서 --allowed-hosts를 주면 통과하고 입력 호스트를 쓴다", () => {
  const r = run(setup(), [...DEPLOY_CMD, ...HOSTS_ARG], { fnExists: 1, url: 1, extraEnv: { ...CUSTOM_EXISTING, OAUTH_MCP_AUTH: "off", FAKE_PERM_SIDS: BOTH_PERMS } });
  assertPassed(r);
  assert.equal(r.written.REMOTE_HARNESS_ALLOWED_HOSTS, API_HOST);
});

test("RPL-545 켜기 경로: OAuth가 꺼진 함수를 이번에 켜면서 옵션 없이 재배포하면 거부한다", () => {
  // 현재 함수는 OAuth가 꺼져 있고 커스텀 호스트를 쓴다. 이번 실행이 OAUTH_MCP_AUTH=on으로 켠다.
  const r = run(setup(), DEPLOY_CMD, { fnExists: 1, url: 1, extraEnv: { ...ONE, FAKE_VAR_REMOTE_HARNESS_PILOT_TOKEN: EXISTING_TOKEN, FAKE_VAR_REMOTE_HARNESS_ALLOWED_HOSTS: API_HOST, FAKE_PERM_SIDS: BOTH_PERMS } });
  assertRefused(r);
  assert.match(r.out, /--allowed-hosts/);
});

test("RPL-545 통과 경로: Function URL 호스트뿐인 함수의 재배포는 옵션 없이 통과한다", () => {
  const env = onFunction({ ...ONE, REMOTE_HARNESS_PILOT_TOKEN: EXISTING_TOKEN, REMOTE_HARNESS_ALLOWED_HOSTS: MCP_HOST });
  const r = run(setup(), DEPLOY_CMD, { fnExists: 1, url: 1, extraEnv: { ...env, FAKE_PERM_SIDS: BOTH_PERMS } });
  assertPassed(r);
  assert.equal(r.written.REMOTE_HARNESS_ALLOWED_HOSTS, MCP_HOST, "Function URL 호스트는 그대로 유지한다");
  const c = run(setup(), CHECK_CMD, { fnExists: 1, url: 1, extraEnv: { ...env, FAKE_PERM_SIDS: BOTH_PERMS } });
  assertPassed(c);
});

test("RPL-545 통과 경로: OAuth가 꺼진 함수의 재배포는 가드 대상이 아니라 옵션 없이 통과한다", () => {
  const env = onFunction({ REMOTE_HARNESS_PILOT_TOKEN: EXISTING_TOKEN, REMOTE_HARNESS_ALLOWED_HOSTS: API_HOST });
  const r = run(setup(), DEPLOY_CMD, { fnExists: 1, url: 0, extraEnv: env });
  assertPassed(r);
  const c = run(setup(), CHECK_CMD, { fnExists: 1, url: 0, extraEnv: env });
  assertPassed(c);
});

test("RPL-545 통과 경로: 새 함수 만들기는 옵션 없이 OAuth를 켜도 통과한다", () => {
  const r = run(setup(), DEPLOY_CMD, { fnExists: 0, url: 0, extraEnv: ONE });
  assertPassed(r);
  assert.match(r.calls, /CALL .* create-function /);
});

test("RPL-545 읽기 실패: 권한 정책을 읽지 못하면 통과시키지 않고 쓰기 전에 멈춘다", () => {
  const r = run(setup(), [...DEPLOY_CMD, ...HOSTS_ARG], { fnExists: 1, url: 1, extraEnv: { ...CUSTOM_EXISTING, FAKE_POLICY_ERR: "1" } });
  assertRefused(r);
  assert.match(r.out, /AWS 조회가 실패/);
});

test("RPL-545 읽기 실패: check-config도 권한 정책 읽기 실패에서 멈춘다", () => {
  const r = run(setup(), [...CHECK_CMD, ...HOSTS_ARG], { fnExists: 1, url: 1, extraEnv: { ...CUSTOM_EXISTING, FAKE_POLICY_ERR: "1" } });
  assertRefused(r);
});

test("RPL-545 읽기 실패: Function URL 조회가 실패하면 통과시키지 않고 쓰기 전에 멈춘다", () => {
  const r = run(setup(), DEPLOY_CMD, { fnExists: 1, url: 1, extraEnv: { ...CUSTOM_EXISTING, FAKE_URL_ERR: "1", FAKE_PERM_SIDS: BOTH_PERMS } });
  assertRefused(r);
  assert.match(r.out, /AWS 조회가 실패/);
});

test("RPL-545 읽기 실패: 허용 호스트 환경변수를 읽지 못하면 통과시키지 않고 쓰기 전에 멈춘다", () => {
  const r = run(setup(), DEPLOY_CMD, { fnExists: 1, url: 1, extraEnv: { ...CUSTOM_EXISTING, FAKE_CONF_ERR_KEY: "REMOTE_HARNESS_ALLOWED_HOSTS", FAKE_PERM_SIDS: BOTH_PERMS } });
  assertRefused(r);
});

test("허용 계정 목록: 이미 켜진 함수에서 목록이 바뀌면 '바뀜', 같으면 '그대로'를 값 없이 알린다 (RPL-633)", () => {
  const NEW_LIST = ["e".repeat(64)].join(",");
  const changed = run(setup(), DEPLOY, { ...EXISTING, extraEnv: { ...onFunction({ ...ONE, ...HUB }), OHMYAI_DOCUMENT_HUB_ACCOUNT_HASHES: NEW_LIST } });
  assert.equal(changed.status, 0, changed.out);
  assert.match(changed.out, /허용 계정 목록: 바뀜/);
  assert.equal(changed.out.includes(NEW_LIST), false, "값을 출력하지 않는다");
  const kept = run(setup(), DEPLOY, { ...EXISTING, extraEnv: onFunction({ ...ONE, ...HUB }) });
  assert.equal(kept.status, 0, kept.out);
  assert.match(kept.out, /허용 계정 목록: 그대로/);
  assert.equal(kept.out.includes(HUB_ACCOUNTS), false, "값을 출력하지 않는다");
});

