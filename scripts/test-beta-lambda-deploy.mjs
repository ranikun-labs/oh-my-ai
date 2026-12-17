#!/usr/bin/env node
// server/deploy/beta-lambda-deploy.sh 단위 시험 (RPL-525). 실제 AWS·npm·SES를 쓰지 않는다.
// PATH 앞에 가짜 aws를 두고 호출을 기록한다. 핵심: 기본값·기능 플래그 ON·진입점 누락에서 AWS 호출이 0건이어야 한다.
// 공개 URL·add-permission·API Gateway 연결 명령은 스크립트 어디에도 없어야 한다.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, "..");
const SCRIPT = path.join(ROOT, "server", "deploy", "beta-lambda-deploy.sh");
const ACCOUNT = "123456789012"; // 시험용 예시 계정 ID(실제 계정 아님)
const ENV = "dev";
const FUNCTIONS = ["apply", "operator", "invite-accept", "signup-link"];

// 가짜 aws: 호출 인자를 로그에 적고 성공으로 끝낸다. 실제 AWS에는 닿지 않는다.
function fakeAws() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "beta-deploy-test-"));
  const bin = path.join(dir, "bin");
  fs.mkdirSync(bin);
  const log = path.join(dir, "calls.log");
  fs.writeFileSync(path.join(bin, "aws"), `#!/usr/bin/env bash\necho "CALL $*" >> "${log}"\necho "{}"\n`, { mode: 0o755 });
  return { bin, log, dir };
}

function run(args, { env = {}, fake = fakeAws() } = {}) {
  const r = spawnSync("bash", [SCRIPT, ...args], {
    encoding: "utf8",
    env: { PATH: `${fake.bin}:${process.env.PATH}`, HOME: fake.dir, ...env },
  });
  const calls = fs.existsSync(fake.log) ? fs.readFileSync(fake.log, "utf8").trim().split("\n").filter(Boolean) : [];
  return { status: r.status, out: `${r.stdout}${r.stderr}`, calls, fake };
}

// 쓰기·공개 경로 명령. 계정 확인(sts get-caller-identity)은 읽기라 허용한다.
const WRITE_CALLS = /create-function|update-function|add-permission|create-function-url-config|put-function|create-log-group|apigateway/;

test("T1 기본값은 no-op: --enable이 없으면 종료 0, AWS 호출 0건", () => {
  const r = run(["deploy", "--account", ACCOUNT, "--env", ENV, "--function", "apply"]);
  assert.equal(r.status, 0);
  assert.match(r.out, /꺼짐/);
  assert.equal(r.calls.length, 0, "기본값에서 AWS를 부르지 않는다");
});

test("T2 기능 플래그가 켜진 값이면 거부한다(기본 OFF 고정)", () => {
  for (const v of ["1", "true", "TRUE", "on", "yes"]) {
    const r = run(["deploy", "--enable", "--account", ACCOUNT, "--env", ENV, "--function", "apply"], { env: { BETA_PUBLIC_API: v } });
    assert.notEqual(r.status, 0, `BETA_PUBLIC_API=${v} 는 거부되어야 한다`);
    assert.match(r.out, /BETA_PUBLIC_API/);
    assert.equal(r.calls.length, 0, "거부는 AWS 호출 0건이다");
  }
});

test("T2b 기능 플래그가 꺼진 값(false·0·빈 값)이면 플래그 때문에 거부하지 않는다", () => {
  for (const v of ["false", "0", ""]) {
    const r = run(["deploy", "--enable", "--account", ACCOUNT, "--env", ENV, "--function", "apply"], { env: { BETA_PUBLIC_API: v } });
    assert.doesNotMatch(r.out, /BETA_PUBLIC_API.*거부|플래그.*켜/, `BETA_PUBLIC_API=${JSON.stringify(v)} 는 플래그 거부 사유가 아니다`);
  }
});

test("T3 operator 함수에 공개 URL·add-permission·API Gateway 연결 명령이 없다(스크립트 전체 정적 검사)", () => {
  // 주석(금지 사항 설명)은 뺀다. 실행 줄에만 명령이 있는지 본다.
  const src = fs.readFileSync(SCRIPT, "utf8").split("\n").filter((l) => !/^\s*#/.test(l)).join("\n");
  assert.equal(/add-permission/.test(src), false, "add-permission 호출이 없어야 한다");
  assert.equal(/create-function-url-config/.test(src), false, "Function URL 생성 호출이 없어야 한다");
  assert.equal(/apigatewayv2|apigateway /.test(src), false, "API Gateway 명령이 없어야 한다");
  assert.equal(/create-log-group/.test(src), false, "로그 그룹은 Terraform이 만든다(스크립트는 만들지 않는다)");
});

test("T3b operator 함수를 선택해도 쓰기 호출(create·update·URL·권한)은 0건이다. 계정 확인 조회만 허용", () => {
  const r = run(["deploy", "--enable", "--account", ACCOUNT, "--env", ENV, "--function", "operator"]);
  assert.notEqual(r.status, 0, "쓰기 단계가 아직 없으므로 끝까지 가지 않는다");
  assert.doesNotMatch(r.calls.join("\n"), WRITE_CALLS);
});

test("T4 함수 이름 검증: 허용 목록 밖의 함수와 잘못된 환경 이름을 거부하고, 정규 이름을 쓴다", () => {
  const bad = run(["deploy", "--enable", "--account", ACCOUNT, "--env", ENV, "--function", "bogus"]);
  assert.notEqual(bad.status, 0);
  assert.equal(bad.calls.length, 0);
  const badEnv = run(["deploy", "--enable", "--account", ACCOUNT, "--env", "dev/../x", "--function", "apply"]);
  assert.notEqual(badEnv.status, 0);
  assert.equal(badEnv.calls.length, 0);
  // 정규 이름은 <env>-platform-devai-beta-<fn>. 진입점 누락 메시지에 그 이름이 나온다.
  const ok = run(["deploy", "--enable", "--account", ACCOUNT, "--env", ENV, "--function", "apply"]);
  assert.match(ok.out, new RegExp(`${ENV}-platform-devai-beta-apply`));
});

test("T5 signup-link(진입점 없음)가 포함되면 all 배포를 거부하고 쓰기 호출은 0건이다", () => {
  const r = run(["deploy", "--enable", "--account", ACCOUNT, "--env", ENV, "--function", "all"]);
  assert.notEqual(r.status, 0);
  assert.match(r.out, new RegExp(`없음: ${ENV}-platform-devai-beta-signup-link`));
  for (const fn of ["apply", "operator", "invite-accept"]) {
    assert.doesNotMatch(r.out, new RegExp(`없음: ${ENV}-platform-devai-beta-${fn}\\b`), `${fn}은 누락으로 보고되지 않는다`);
  }
  assert.doesNotMatch(r.calls.join("\n"), WRITE_CALLS, "진입점 누락은 아무 쓰기도 하지 않는다");
});

test("T5b signup-link 단독 배포는 진입점 누락으로 거부한다", () => {
  const r = run(["deploy", "--enable", "--account", ACCOUNT, "--env", ENV, "--function", "signup-link"]);
  assert.notEqual(r.status, 0);
  assert.match(r.out, new RegExp(`없음: ${ENV}-platform-devai-beta-signup-link`));
  assert.doesNotMatch(r.calls.join("\n"), WRITE_CALLS);
});

test("T6 계정 ID·ARN을 스크립트에 하드코딩하지 않는다", () => {
  const src = fs.readFileSync(SCRIPT, "utf8");
  assert.equal(/\b\d{12}\b/.test(src), false, "12자리 계정 ID 리터럴이 없어야 한다");
  assert.equal(/arn:aws:/.test(src), false, "ARN 리터럴이 없어야 한다");
  assert.equal(/BETA_PUBLIC_API=true/.test(src), false, "기능을 켜는 값이 스크립트에 없어야 한다");
});

test("T7 쓰기 명령은 진입점 검사 뒤에만 나온다(정적 순서 검사)", () => {
  const src = fs.readFileSync(SCRIPT, "utf8");
  const entryCheck = src.indexOf("check_entry_points");
  const firstWrite = src.search(/aws_cli lambda (create|update)-function/);
  assert.ok(entryCheck > 0, "진입점 검사 함수가 있어야 한다");
  // 현재 HEAD에는 쓰기 호출이 없다(진입점 누락으로 연결하지 않음). 쓰기가 생기면 진입점 검사 뒤에만 와야 한다.
  assert.ok(firstWrite === -1 || firstWrite > entryCheck, "쓰기 호출은 진입점 검사 뒤에 있어야 한다");
});

// ---- RPL-525 추가: Beta 전용 패키지. 공유 패키지 목록(build-package.sh·lambda-pilot.sh)은 건드리지 않는다.
test("P1 FAIL→PASS: package 명령은 server/beta 진입점 2개를 담은 Beta 전용 zip을 만든다(AWS 호출 0건, 오프라인 의존성 생략)", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "beta-pkg-test-"));
  const zip = path.join(dir, "beta.zip");
  const r = spawnSync("bash", [SCRIPT, "package", "--out", zip], {
    encoding: "utf8",
    env: { PATH: process.env.PATH, HOME: dir, TMPDIR: dir, BETA_PACKAGE_SKIP_NPM: "1" },
  });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.existsSync(zip), true);
  const list = spawnSync("unzip", ["-Z1", zip], { encoding: "utf8" }).stdout.split("\n");
  assert.ok(list.includes("server/beta/lambda-public.mjs"), "공개 진입점이 들어 있어야 한다");
  assert.ok(list.includes("server/beta/lambda-operator.mjs"), "운영자 진입점이 들어 있어야 한다");
  assert.equal(list.some((l) => l.startsWith("server/src/") || l.startsWith("server/oauth/")), false, "MCP·OAuth 코드는 넣지 않는다");
  assert.match(r.stdout, /package_sha256=[0-9a-f]{64}/);
});

test("P2: 공유 패키지 목록(build-package.sh)에는 server/beta가 없다(기존 시험과 같은 목록 유지)", () => {
  const src = fs.readFileSync(path.join(ROOT, "scripts", "deploy", "build-package.sh"), "utf8");
  assert.equal(/server\/beta/.test(src), false);
});
