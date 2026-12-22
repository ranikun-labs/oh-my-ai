#!/usr/bin/env node
// RPL-459: server/deploy/lambda-pilot.sh 긴급 정지 보존과 배포 SHA 추적 시험.
// 실제 AWS·npm을 쓰지 않는다. PATH 앞에 가짜 aws·npm·zip·openssl을 두고 호출 기록과 상태 파일로 검증한다.
// 시험용 값만 쓴다(계정 ID 예시, 가짜 토큰). 실제 계정·ARN·URL·토큰은 이 파일에 없다.
// LAMBDA_PILOT_SCRIPT로 다른 스크립트를 넘기면 같은 시험을 그 스크립트에 적용한다(수정 전 FAIL 확인용).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, "..");
const SCRIPT = process.env.LAMBDA_PILOT_SCRIPT || path.join(ROOT, "server", "deploy", "lambda-pilot.sh");
const WORKFLOW = path.join(ROOT, ".github", "workflows", "remote-harness-lambda-deploy.yml");
const NAME = "ranikun-remote-harness-pilot";
const REGION = "ap-northeast-2";
const ACCOUNT = "123456789012"; // 시험용 예시 계정 ID
const TOKEN = "TESTTOKEN-existing-0123456789abcdef";
const NEW_TOKEN = "TESTTOKEN-new-fedcba9876543210";
const HOST = "abc123.lambda-url.ap-northeast-2.on.aws";
const STOP_MSG = "긴급 정지 중: deploy를 중단한다. resume을 명시적으로 실행한 뒤 다시 배포하라";
const SHA = (() => {
  const r = spawnSync("git", ["-C", ROOT, "rev-parse", "HEAD"], { encoding: "utf8" });
  return r.status === 0 ? r.stdout.trim() : "";
})();

// 가짜 aws. 주의: JS 템플릿이므로 백틱과 달러 중괄호를 쓰지 않는다.
const FAKE_AWS = `#!/usr/bin/env bash
S="$FAKE_STATE"
echo "CALL $*" >> "$FAKE_LOG"
while [ "$1" = "--profile" ] || [ "$1" = "--region" ]; do shift 2; done
SVC="$1"; SUB="$2"
ALL="$*"
fail() { echo "$1" >&2; exit 254; }
set_desc() {
  v=""; prev=""
  for a in "$@"; do if [ "$prev" = "--description" ]; then v="$a"; fi; prev="$a"; done
  if [ "$FAKE_WRONG_DESC" = "1" ]; then v="src=0000000000000000000000000000000000000000"; fi
  printf '%s' "$v" > "$S/desc"
}
case "$SVC:$SUB" in
  sts:get-caller-identity) echo "$FAKE_ACCOUNT"; exit 0 ;;
  iam:get-role) [ -f "$S/role" ] || fail NoSuchEntity; echo "arn:aws:iam::$FAKE_ACCOUNT:role/x"; exit 0 ;;
  iam:list-role-tags)
    case "$ALL" in *ManagedBy*) echo script ;; *aws:cloudformation*) echo None ;; *) echo remote-harness-pilot ;; esac; exit 0 ;;
  logs:describe-log-groups) if [ -f "$S/lg" ]; then echo "/aws/lambda/$NAME"; fi; exit 0 ;;
  logs:list-tags-for-resource)
    case "$ALL" in *tags.ManagedBy*) echo script ;; *) echo remote-harness-pilot ;; esac; exit 0 ;;
  logs:put-retention-policy) exit 0 ;;
  lambda:get-function-configuration)
    [ -f "$S/fn" ] || fail ResourceNotFoundException
    case "$ALL" in
      *FunctionArn*) echo "arn:aws:lambda:ap-northeast-2:$FAKE_ACCOUNT:function:$NAME" ;;
      *Description*) if [ "$FAKE_DESC_READ_FAIL" = "1" ]; then echo "AccessDeniedException: injected" >&2; exit 254; fi
        if [ -f "$S/desc" ]; then cat "$S/desc"; else echo None; fi ;;
      *Environment.Variables.REMOTE_HARNESS_PILOT_TOKEN*) echo "$FAKE_TOKEN" ;;
      *Environment.Variables.REMOTE_HARNESS_ALLOWED_HOSTS*) echo "$FAKE_HOSTS" ;;
      *Environment.Variables.OHMYAI_GITHUB_TOKEN*) echo None ;;
      *Environment.Variables.OHMYAI_KNOWLEDGE_PUBLIC_ALLOWLIST*) echo None ;;
      *Environment.Variables.OH_MY_AI_BETA_MODE*) echo None ;;
      *Environment.Variables.*) echo None ;;
      *) echo "Active Successful nodejs22.x arm64 256 10 src/lambda.handler" ;;
    esac; exit 0 ;;
  lambda:list-tags)
    case "$ALL" in *Tags.ManagedBy*) echo script ;; *) echo remote-harness-pilot ;; esac; exit 0 ;;
  lambda:get-function-concurrency)
    n=$(cat "$S/reads" 2>/dev/null || echo 0); n=$((n+1)); echo "$n" > "$S/reads"
    if [ -n "$FAKE_STOP_ON_READ" ] && [ "$FAKE_STOP_ON_READ" = "$n" ]; then echo 0 > "$S/conc"; fi
    if [ "$FAKE_CONC_READ_FAIL" = "1" ]; then echo "AccessDeniedException: injected" >&2; exit 254; fi
    if [ "$FAKE_CONC_READ_FAIL" = "2" ]; then echo "ResourceNotFoundException: injected" >&2; exit 254; fi
    if [ -f "$S/conc" ]; then cat "$S/conc"; else echo None; fi; exit 0 ;;
  lambda:put-function-concurrency)
    v=""; prev=""
    for a in "$@"; do if [ "$prev" = "--reserved-concurrent-executions" ]; then v="$a"; fi; prev="$a"; done
    if [ "$FAKE_CONC_STICKY" != "1" ]; then echo "$v" > "$S/conc"; fi; exit 0 ;;
  lambda:create-function) touch "$S/fn"; set_desc "$@"; exit 0 ;;
  lambda:update-function-code)
    if [ "$FAKE_STOP_DURING" = "1" ]; then echo 0 > "$S/conc"; fi
    exit 0 ;;
  lambda:update-function-configuration) set_desc "$@"; exit 0 ;;
  lambda:wait) exit 0 ;;
  lambda:get-function-url-config)
    [ -f "$S/url" ] || fail ResourceNotFoundException
    echo "https://$FAKE_HOSTS/"; exit 0 ;;
  lambda:create-function-url-config) touch "$S/url"; echo '{}'; exit 0 ;;
  lambda:add-permission|lambda:remove-permission) exit 0 ;;
  *) echo "unexpected call: $SVC $SUB" >&2; exit 2 ;;
esac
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

const FAKE_OPENSSL = `#!/usr/bin/env bash
echo "$FAKE_NEW_TOKEN"
`;

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lambda-pilot-stop-"));
  const bin = path.join(dir, "bin");
  const state = path.join(dir, "state");
  fs.mkdirSync(bin);
  fs.mkdirSync(state);
  for (const [name, body] of [["aws", FAKE_AWS], ["npm", FAKE_NPM], ["zip", FAKE_ZIP], ["openssl", FAKE_OPENSSL]]) {
    fs.writeFileSync(path.join(bin, name), body, { mode: 0o755 });
  }
  return { dir, state, log: path.join(dir, "calls.log") };
}

// 상태 표식: role·lg·url·fn은 빈 파일, conc·desc는 값을 쓴다. conc가 null이면 파일을 만들지 않는다(None).
function seed(ctx, { fn = true, conc = null, desc = null } = {}) {
  const st = ctx.state;
  fs.writeFileSync(path.join(st, "role"), "");
  fs.writeFileSync(path.join(st, "lg"), "");
  fs.writeFileSync(path.join(st, "url"), "");
  if (fn) fs.writeFileSync(path.join(st, "fn"), "");
  if (conc !== null) fs.writeFileSync(path.join(st, "conc"), String(conc));
  if (desc !== null) fs.writeFileSync(path.join(st, "desc"), desc);
}

function run(ctx, args, extraEnv = {}) {
  const env = {
    PATH: `${ctx.dir}/bin:${process.env.PATH}`,
    HOME: ctx.dir,
    TMPDIR: ctx.dir,
    FAKE_LOG: ctx.log,
    FAKE_STATE: ctx.state,
    FAKE_ACCOUNT: ACCOUNT,
    FAKE_TOKEN: TOKEN,
    FAKE_NEW_TOKEN: NEW_TOKEN,
    FAKE_HOSTS: HOST,
    OHMYAI_KNOWLEDGE_PUBLIC_ALLOWLIST: "acme/docs-a", // RPL-357: 빈 허용 목록 거부를 통과하는 시험용 가짜 값
    FAKE_STOP_DURING: "0",
    FAKE_WRONG_DESC: "0",
    FAKE_CONC_READ_FAIL: "0",
    FAKE_STOP_ON_READ: "",
    FAKE_DESC_READ_FAIL: "0",
    LAMBDA_PILOT_SKIP_SMOKE: "1",
    LAMBDA_PILOT_RETRY_SLEEP: "0",
    ...extraEnv,
  };
  const r = spawnSync("bash", [SCRIPT, ...args], { env, encoding: "utf8", cwd: ctx.dir });
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
}

const deployArgs = ["deploy", "--account", ACCOUNT, "--region", REGION, "--skip-role-write"];
const resumeArgs = ["resume", "--account", ACCOUNT, "--region", REGION];

function calls(ctx) {
  if (!fs.existsSync(ctx.log)) return [];
  return fs.readFileSync(ctx.log, "utf8").split("\n").filter(Boolean);
}
const isConcWrite = (c) => c.includes("put-function-concurrency");
const isPositiveConcWrite = (c) => isConcWrite(c) && !/--reserved-concurrent-executions 0(\s|$)/.test(c);
const concFile = (ctx) => fs.readFileSync(path.join(ctx.state, "conc"), "utf8").trim();

test("(a) 정지(0) 상태에서 deploy는 시작 전에 중단한다: 코드·설정·동시 실행 쓰기 없음", () => {
  const ctx = setup();
  seed(ctx, { conc: 0, desc: "src=" + "1".repeat(40) });
  const r = run(ctx, deployArgs);
  assert.notEqual(r.status, 0);
  assert.ok(r.out.includes(STOP_MSG), `안내 문구 없음:\n${r.out}`);
  const c = calls(ctx);
  assert.equal(c.filter((x) => /update-function-code|update-function-configuration|create-function|put-function-concurrency/.test(x)).length, 0);
  assert.equal(c.filter((x) => x.startsWith("NPM") || x.startsWith("ZIP")).length, 0, "패키지 빌드 전에 멈춰야 한다");
  assert.equal(concFile(ctx), "0");
});

test("(b) 정상(2) 상태 deploy: 동시 실행 쓰기 없음, 설정 갱신 호출에 src=HEAD SHA 포함", () => {
  const ctx = setup();
  seed(ctx, { conc: 2, desc: "src=" + "1".repeat(40) });
  const r = run(ctx, deployArgs);
  assert.equal(r.status, 0, r.out);
  const c = calls(ctx);
  assert.equal(c.filter(isConcWrite).length, 0, "기존 함수 경로는 동시 실행을 쓰지 않는다");
  const upd = c.filter((x) => x.includes("update-function-configuration"));
  assert.equal(upd.length, 1);
  assert.ok(upd[0].includes(`--description src=${SHA}`), `Description 누락: ${upd[0]}`);
  assert.equal(concFile(ctx), "2");
  assert.ok(r.out.includes(`배포 SHA 확인 통과: src=${SHA}`));
});

test("(c) deploy 도중 0으로 바뀌면 끝에서 0을 유지하고 실패로 보고한다. 양수 쓰기 없음", () => {
  const ctx = setup();
  seed(ctx, { conc: 2, desc: "src=" + "1".repeat(40) });
  const r = run(ctx, deployArgs, { FAKE_STOP_DURING: "1" });
  assert.notEqual(r.status, 0);
  assert.ok(r.out.includes("배포 중 정지가 들어왔다"), r.out);
  assert.equal(concFile(ctx), "0");
  assert.equal(calls(ctx).filter(isConcWrite).length, 0, "deploy가 동시 실행을 쓰면 안 된다");
});

test("(d) 동시 실행 읽기 실패(권한 오류)면 중단한다: 코드 갱신 없음, resume 안내 없음", () => {
  const ctx = setup();
  seed(ctx, { conc: 2, desc: "src=" + "1".repeat(40) });
  const r = run(ctx, deployArgs, { FAKE_CONC_READ_FAIL: "1" });
  assert.notEqual(r.status, 0);
  assert.ok(!r.out.includes("resume으로 설정"), `읽기 실패에 resume 안내가 나오면 안 된다:\n${r.out}`);
  assert.ok(!r.out.includes("설정돼 있지 않다"), r.out);
  assert.equal(calls(ctx).filter((x) => /update-function-code|update-function-configuration|put-function-concurrency/.test(x)).length, 0);
  assert.equal(calls(ctx).filter(isConcWrite).length, 0);
});

test("(d3) 읽기 응답이 NotFound여도 resume 안내 없이 중단한다, 쓰기 호출 0건", () => {
  const ctx = setup();
  seed(ctx, { conc: 2, desc: "src=" + "1".repeat(40) });
  const r = run(ctx, deployArgs, { FAKE_CONC_READ_FAIL: "2" });
  assert.notEqual(r.status, 0);
  assert.ok(!r.out.includes("resume으로 설정"), r.out);
  assert.equal(calls(ctx).filter(isConcWrite).length, 0);
  assert.equal(calls(ctx).filter((x) => /update-function-code|update-function-configuration/.test(x)).length, 0);
});

test("(d4) 읽기 응답이 빈 값이면 resume 안내 없이 중단한다", () => {
  const ctx = setup();
  seed(ctx, { conc: 2, desc: "src=" + "1".repeat(40) });
  fs.writeFileSync(path.join(ctx.state, "conc"), "");
  const r = run(ctx, deployArgs);
  assert.notEqual(r.status, 0);
  assert.ok(r.out.includes("빈 응답") && !r.out.includes("resume으로 설정"), r.out);
  assert.equal(calls(ctx).filter((x) => /update-function-code|update-function-configuration|put-function-concurrency/.test(x)).length, 0);
});

test("(d2) 동시 실행 값이 없음(None)이면 fail-closed로 중단한다", () => {
  const ctx = setup();
  seed(ctx, { conc: null, desc: "src=" + "1".repeat(40) });
  const r = run(ctx, deployArgs);
  assert.notEqual(r.status, 0);
  assert.equal(calls(ctx).filter((x) => /update-function-code|update-function-configuration/.test(x)).length, 0);
});

test("(e) verify에서 Description SHA가 다르면 실패한다", () => {
  const ctx = setup();
  seed(ctx, { conc: 2, desc: "src=" + "1".repeat(40) });
  const r = run(ctx, deployArgs, { FAKE_WRONG_DESC: "1" });
  assert.notEqual(r.status, 0);
  assert.ok(r.out.includes("배포 SHA 확인 실패"), r.out);
});

test("(f) 양수 동시 실행 쓰기는 resume과 최초 생성 경로에만 있다", () => {
  // 정지 상태의 resume은 2로 되돌린다.
  const ctx = setup();
  seed(ctx, { conc: 0, desc: "src=" + "1".repeat(40) });
  const r = run(ctx, resumeArgs);
  assert.equal(r.status, 0, r.out);
  const c = calls(ctx);
  assert.equal(c.filter(isPositiveConcWrite).length, 1);
  assert.equal(concFile(ctx), "2");

  // 최초 생성: create-function 뒤에 동시 실행 2를 한 번 쓰고, 생성 호출에도 SHA를 넣는다.
  const ctx2 = setup();
  seed(ctx2, { fn: false });
  const r2 = run(ctx2, deployArgs);
  assert.equal(r2.status, 0, r2.out);
  const c2 = calls(ctx2);
  const createIdx = c2.findIndex((x) => x.includes("create-function "));
  const concIdx = c2.findIndex(isPositiveConcWrite);
  assert.ok(createIdx >= 0 && concIdx > createIdx, "최초 생성 뒤에만 양수 쓰기");
  assert.ok(c2[createIdx].includes(`--description src=${SHA}`));
  assert.equal(c2.filter(isPositiveConcWrite).length, 1);
});

test("(f2) 스크립트 구조: deploy 안의 동시 실행 쓰기는 최초 생성 분기(create_function 바로 뒤)에만 있다", () => {
  const text = fs.readFileSync(SCRIPT, "utf8");
  const sites = text.split("\n").filter((l) => /^\s*set_concurrency\s/.test(l));
  assert.equal(sites.length, 3, `호출처 ${sites.length}곳 (stop·resume·deploy 최초 생성 3곳이어야 한다)`);
  const lines = text.slice(text.indexOf("cmd_deploy() {"), text.indexOf("cmd_status() {")).split("\n");
  const setAt = lines.findIndex((l) => /^\s*set_concurrency\s/.test(l));
  assert.ok(setAt > 0, "deploy 안에 쓰기가 있어야 한다(최초 생성)");
  const createAt = lines.findIndex((l) => /^\s*create_function\s*$/.test(l));
  assert.ok(createAt > 0 && createAt < setAt, "쓰기는 create_function 뒤여야 한다");
  // create_function과 쓰기 사이에는 주석·빈 줄만 있어야 한다 (fi·else로 빠져나간 뒤의 쓰기는 거부)
  const between = lines.slice(createAt + 1, setAt);
  assert.ok(between.every((l) => /^\s*(#.*)?$/.test(l)), `create_function과 쓰기 사이에 분기 종료가 있다: ${between}`);
  assert.equal(lines.filter((l) => /^\s*set_concurrency\s/.test(l)).length, 1, "deploy 안의 쓰기는 1곳뿐");
});

test("(f3) resume --concurrency: 준 값으로 바꾸고, 값 없는 resume은 올려 둔 상한을 낮추지 않는다 (RPL-450)", () => {
  for (const [cur, extra, expected] of [[2, ["--concurrency", "10"], "10"], [0, ["--concurrency", "10"], "10"], [10, ["--concurrency", "2"], "2"], [null, [], "2"], [2, [], "2"]]) {
    const ctx = setup(); seed(ctx, { conc: cur });
    const r = run(ctx, [...resumeArgs, ...extra]);
    assert.equal(r.status, 0, r.out); assert.equal(concFile(ctx), expected);
    assert.equal(calls(ctx).filter(isConcWrite).length, 1);
  }
  const kept = setup(); seed(kept, { conc: 10 });
  const r = run(kept, resumeArgs);
  assert.notEqual(r.status, 0); assert.ok(r.out.includes("이미 10"), r.out);
  assert.equal(concFile(kept), "10"); assert.equal(calls(kept).filter(isConcWrite).length, 0);
});

test("(f4) --concurrency: 잘못된 값과 resume이 아닌 명령은 AWS 호출 없이 거부하고, deploy는 올려 둔 값을 유지한다", () => {
  for (const args of [...["0", "-1", "1.5", "010", "", "101"].map((v) => [...resumeArgs, "--concurrency", v]), [...deployArgs, "--concurrency", "10"], ["stop", ...resumeArgs.slice(1), "--concurrency", "10"]]) {
    const ctx = setup(); seed(ctx, { conc: 2 });
    const r = run(ctx, args);
    assert.notEqual(r.status, 0, args.join(" ")); assert.ok(r.out.includes("--concurrency"), r.out); assert.equal(calls(ctx).length, 0, args.join(" "));
  }
  const ctx = setup(); seed(ctx, { conc: 10 });
  const r = run(ctx, deployArgs);
  assert.equal(r.status, 0, r.out); assert.equal(concFile(ctx), "10"); assert.equal(calls(ctx).filter(isConcWrite).length, 0);
});

const setArgs = ["set-concurrency", ...resumeArgs.slice(1)];

test("(f5) set-concurrency: 정지가 아닌 함수의 상한만 바꾸고, 정지·값 누락·잘못된 값은 쓰지 않는다 (RPL-450)", () => {
  for (const [cur, n] of [[2, "10"], [10, "2"], [null, "10"]]) {
    const ctx = setup(); seed(ctx, { conc: cur });
    const r = run(ctx, [...setArgs, "--concurrency", n]);
    assert.equal(r.status, 0, r.out); assert.equal(concFile(ctx), n);
    assert.equal(calls(ctx).filter(isConcWrite).length, 1);
    assert.ok(r.out.includes(`${cur ?? "None"} -> ${n}`), r.out);
  }
  // 처음부터 정지(0)이거나, 쓰기 직전 읽기(2번째)에서 정지가 들어온 경우
  for (const [cur, extra] of [[0, {}], [2, { FAKE_STOP_ON_READ: "2" }]]) {
    const ctx = setup(); seed(ctx, { conc: cur });
    const r = run(ctx, [...setArgs, "--concurrency", "10"], extra);
    assert.notEqual(r.status, 0); assert.ok(r.out.includes("긴급 정지"), r.out);
    assert.equal(concFile(ctx), "0"); assert.equal(calls(ctx).filter(isConcWrite).length, 0);
  }
  for (const extra of [[], ["--concurrency", "0"], ["--concurrency", "101"]]) {
    const ctx = setup(); seed(ctx, { conc: 2 });
    const r = run(ctx, [...setArgs, ...extra]);
    assert.notEqual(r.status, 0); assert.equal(calls(ctx).length, 0);
  }
});

test("(f6) resume·set-concurrency: 첫 읽기 실패는 쓰지 않고, 쓴 뒤 값이 다르면 실패한다 (RPL-450)", () => {
  for (const base of [resumeArgs, setArgs]) {
    const args = [...base, "--concurrency", "10"];
    for (const mode of ["1", "2"]) {
      const ctx = setup(); seed(ctx, { conc: 2 });
      const r = run(ctx, args, { FAKE_CONC_READ_FAIL: mode });
      assert.notEqual(r.status, 0); assert.ok(r.out.includes("아무것도 바꾸지 않았습니다"), r.out);
      assert.equal(calls(ctx).filter(isConcWrite).length, 0); assert.equal(concFile(ctx), "2");
    }
    const ctx = setup(); seed(ctx, { conc: 2 });
    const r = run(ctx, args, { FAKE_CONC_STICKY: "1" });
    assert.notEqual(r.status, 0); assert.ok(r.out.includes("반영되지 않았습니다 (동시 실행 값: 2)"), r.out);
    assert.ok(!r.out.includes("완료") && !r.out.includes("아무것도 바꾸지 않았습니다"), r.out);
    assert.equal(calls(ctx).filter(isConcWrite).length, 1);
  }
});

test("(g) workflow push paths가 패키지 입력(PACKAGE_PATHS)을 모두 덮는다 (스크립트에서 읽어 대조)", (t) => {
  const text = fs.readFileSync(SCRIPT, "utf8");
  const m = text.match(/PACKAGE_PATHS=\(([\s\S]*?)\)/);
  assert.ok(m, "PACKAGE_PATHS 배열을 찾지 못했다");
  const pkg = m[1].replace(/\\\n/g, " ").split(/\s+/).filter(Boolean);
  assert.ok(pkg.length >= 5, `패키지 입력 파싱 실패: ${pkg}`);
  const wf = fs.readFileSync(WORKFLOW, "utf8");
  // RPL-459: push 트리거를 제거했다. 덮임 대조는 push 트리거가 있을 때만 뜻이 있어 건너뛴다.
  // 트리거 없음 자체는 test-remote-harness-deploy-workflow.mjs의 RPL-459 테스트가 본다.
  if (!/^  push:\s*$/m.test(wf)) return t.skip("RPL-459: push 트리거 없음 — paths 덮임 대조 대상 없음");
  const pushPart = wf.slice(wf.indexOf("  push:"), wf.indexOf("permissions:"));
  const patterns = [...pushPart.matchAll(/^\s+- "([^"]+)"$/gm)].map((x) => x[1]);
  const covers = (pat, p) => (pat.endsWith("/**") ? (p === pat.slice(0, -3) || p.startsWith(pat.slice(0, -3) + "/")) : pat === p);
  const missing = pkg.filter((p) => !patterns.some((pat) => covers(pat, p)));
  assert.deepEqual(missing, [], `workflow paths에 없는 패키지 입력: ${missing}`);
});

test("(h) 동시 실행이 설정돼 있지 않으면(None) resume 안내와 함께 중단한다", () => {
  const ctx = setup();
  seed(ctx, { conc: null, desc: "src=" + "1".repeat(40) });
  const r = run(ctx, deployArgs);
  assert.notEqual(r.status, 0);
  assert.ok(r.out.includes("동시 실행이 설정돼 있지 않다") && r.out.includes("resume"), r.out);
  assert.equal(calls(ctx).filter((x) => /update-function-code|update-function-configuration/.test(x)).length, 0);
});

test("(i) 패키지 archive는 DEPLOY_SHA 커밋으로 만든다 (실행 중 HEAD가 바뀌어도)", () => {
  // git 래퍼: 두 번째 rev-parse HEAD부터 가짜 SHA를 돌려줘 'HEAD가 중간에 움직인' 상황을 흉내 낸다.
  const ctx = setup();
  const realGit = spawnSync("bash", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
  const shim = `#!/usr/bin/env bash
if [ "$1" = "-C" ] && [ "$3" = "rev-parse" ] && [ "$4" = "HEAD" ]; then
  n=$(cat "$FAKE_STATE/revparse" 2>/dev/null || echo 0); n=$((n+1)); echo "$n" > "$FAKE_STATE/revparse"
  if [ "$n" -ge 2 ]; then echo ffffffffffffffffffffffffffffffffffffffff; exit 0; fi
fi
echo "GIT $*" >> "$FAKE_LOG"
exec "${realGit}" "$@"
`;
  fs.writeFileSync(path.join(ctx.dir, "bin", "git"), shim, { mode: 0o755 });
  seed(ctx, { conc: 2, desc: "src=" + "1".repeat(40) });
  const r = run(ctx, deployArgs);
  assert.equal(r.status, 0, r.out);
  const arch = calls(ctx).filter((x) => x.startsWith("GIT ") && x.includes(" archive "));
  assert.equal(arch.length, 1, `archive 호출 1회 기대: ${arch}`);
  assert.ok(arch[0].includes(` ${SHA} `), `archive 인자가 DEPLOY_SHA가 아니다: ${arch[0]}`);
  assert.ok(!/ archive --format=tar HEAD /.test(arch[0]), "archive가 HEAD 이름을 직접 쓰면 안 된다");
  const upd = calls(ctx).filter((x) => x.includes("update-function-configuration"));
  assert.ok(upd[0].includes(`--description src=${SHA}`));
});

test("(l) 코드 업로드 직전에 정지가 들어오면 업로드하지 않고 중단한다 (읽기 2번째에 정지 주입)", () => {
  const ctx = setup();
  seed(ctx, { conc: 2, desc: "src=" + "1".repeat(40) });
  const r = run(ctx, deployArgs, { FAKE_STOP_ON_READ: "2" });
  assert.notEqual(r.status, 0);
  assert.ok(r.out.includes(STOP_MSG), r.out);
  assert.equal(calls(ctx).filter((x) => /update-function-code|update-function-configuration/.test(x)).length, 0, "업로드 전에 멈춰야 한다");
  assert.equal(concFile(ctx), "0");
});

test("(j) 쓰기 전 실패는 '아무것도 바꾸지 않았다', 쓰기 후 실패는 status 확인 문구를 낸다", () => {
  const pre = setup();
  seed(pre, { conc: 2, desc: "src=" + "1".repeat(40) });
  const rPre = run(pre, deployArgs, { FAKE_CONC_READ_FAIL: "1" });
  assert.notEqual(rPre.status, 0);
  assert.ok(rPre.out.includes("아무것도 바꾸지 않았습니다"), rPre.out);
  assert.ok(!rPre.out.includes("status로 확인"), rPre.out);

  const post = setup();
  seed(post, { conc: 2, desc: "src=" + "1".repeat(40) });
  const rPost = run(post, deployArgs, { FAKE_WRONG_DESC: "1" });
  assert.notEqual(rPost.status, 0);
  assert.ok(rPost.out.includes("배포 SHA 확인 실패"), rPost.out);
  assert.ok(rPost.out.includes("status로 확인"), rPost.out);
  assert.ok(!rPost.out.includes("아무것도 바꾸지 않았습니다"), `쓰기 후 실패에 '아무것도 바꾸지 않았다'가 나오면 안 된다:\n${rPost.out}`);
});

test("(k) workflow 동시성 그룹: stop·resume은 같은 제어 그룹, push·deploy·status는 다른 그룹 (이벤트×action 표로 고정)", () => {
  const wf = fs.readFileSync(WORKFLOW, "utf8");
  const m = wf.match(/^concurrency:\n\s+group: \$\{\{ (.+) \}\}\n\s+cancel-in-progress: false/m);
  assert.ok(m, "concurrency group 식이 없다(정적 분리 필요)");
  const group = (event, action) => {
    const js = m[1].replace(/github\.event_name/g, JSON.stringify(event)).replace(/inputs\.action/g, JSON.stringify(action));
    return Function(`"use strict"; return (${js});`)();
  };
  // 고정 표: 이벤트·action 조합 → 기대 그룹. 한쪽만 바뀌어도 실패한다.
  // RPL-459: push 행은 실제로 실행되지 않는다(push 트리거 제거). 식 자체의 회귀 확인용으로만 남긴다.
  // 실행 트리거 없음은 같은 파일의 RPL-459 정적 테스트(test-remote-harness-deploy-workflow.mjs)가 본다.
  const table = [
    ["push", "", "remote-harness-lambda-pilot"],
    ["workflow_dispatch", "deploy", "remote-harness-lambda-pilot"],
    ["workflow_dispatch", "status", "remote-harness-lambda-pilot"],
    ["workflow_dispatch", "stop", "remote-harness-lambda-control"],
    ["workflow_dispatch", "resume", "remote-harness-lambda-control"],
  ];
  for (const [event, action, want] of table) {
    assert.equal(group(event, action), want, `${event}/${action}`);
  }
  assert.ok(/cancel-in-progress: false/.test(wf));
});

test("(j2) 쓰기 뒤 Description 읽기 실패: '아무것도 바꾸지 않았다'와 status 안내가 함께 나오면 안 된다", () => {
  const ctx = setup();
  seed(ctx, { conc: 2, desc: "src=" + "1".repeat(40) });
  const r = run(ctx, deployArgs, { FAKE_DESC_READ_FAIL: "1" });
  assert.notEqual(r.status, 0);
  assert.ok(r.out.includes("status로 확인"), r.out);
  assert.ok(!r.out.includes("아무것도 바꾸지 않았습니다"), `모순 문구:\n${r.out}`);
  assert.ok(calls(ctx).some((x) => x.includes("update-function-configuration")), "쓰기 뒤 실패여야 한다");
});
