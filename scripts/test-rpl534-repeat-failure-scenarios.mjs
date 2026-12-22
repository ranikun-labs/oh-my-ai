#!/usr/bin/env node
// RPL-534 완료 조건 1: 실제로 겪은 반복 실패를 기존 장부·검사기 CLI로 재현하는 회귀 시나리오.
// 새 판정기는 없다. 장부 CLI(failure-ledger.mjs)와 테스트 계약 검사 CLI를 그대로 실행한다.
//
// 결과는 두 종류다.
//  - ok : 바라는 동작이 실제로 나온다.
//  - GAP: 바라는 동작(desired)이 나오지 않는다. 기대값을 낮추지 않고 "현재 막지 못함"으로 출력한다.
//    틈이 닫혀 desired가 나오면 이 시험이 실패한다. 그때 GAP을 일반 시나리오로 올린다.
// 이 시험은 "기록이 들어왔을 때 멈추는가"를 본다. 실패를 자동으로 기록하는 연결은 증명하지 않는다.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { evaluateScopeFailures } from "./lib/failure-ledger.mjs";
import { isolatedGitEnv } from "./lib/merge-boundary.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const LEDGER_CLI = path.join(here, "failure-ledger.mjs");
const CONTRACT_CLI = path.join(here, "ci", "check-test-contract-changes.mjs");
const temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), "oh-my-ai-rpl534-repeat."));
const repository = path.join(temporaryRoot, "repository");
const stateRoot = path.join(temporaryRoot, "state-root");
fs.mkdirSync(repository);
// git hook 안처럼 GIT_DIR 등이 설정된 환경에서도 임시 저장소 밖에 커밋하지 않게 한다.
const env = { ...isolatedGitEnv(process.env), OH_MY_AI_STATE_ROOT: stateRoot };
// gate()는 이 프로세스에서 git을 부르므로 같은 변수를 여기서도 지운다.
for (const name of Object.keys(process.env)) if (!(name in env)) delete process.env[name];

const ALLOW = 0;
const STOPPED = 2;
const sha = digit => String(digit).repeat(40);
const scenarios = [];
const scenario = (name, fn) => scenarios.push({ name, fn });
// observe()가 실제 결과를 돌려준다. current는 지금 동작, desired는 틈이 닫혔을 때의 동작이다.
const knownGap = (name, { current, desired, observe }) => scenarios.push({ name, gap: true, fn: () => {
  const actual = observe();
  assert.notEqual(actual, desired, "틈이 닫혔다. GAP을 일반 시나리오로 올려야 한다");
  assert.equal(actual, current, "알려진 틈과 다른 동작이다. 원인을 다시 확인해야 한다");
} });

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { encoding: "utf8", env, ...options });
  if (result.error) throw result.error;
  return result;
}

function ledger(...args) {
  return run(process.execPath, [LEDGER_CLI, ...args, "--cwd", repository]);
}

function record(scope, key, strategy, { source = "review", head } = {}) {
  return ledger("record", "--scope", scope, "--source", source, "--invariant-key", key,
    "--strategy", strategy, ...(head ? ["--head-sha", head] : []));
}

function approachChange(scope, key, newStrategy) {
  return ledger("approach-change", "--scope", scope, "--invariant-key", key, "--by", "scenario-test",
    "--reason", "같은 원인 반복", "--new-strategy", newStrategy, "--ref", "https://example.invalid/RPL-534");
}

function retryCheck(scope, key, candidate) {
  return ledger("retry-check", "--scope", scope, "--invariant-key", key, "--candidate-head-sha", candidate);
}

function assertStopped(result, { status, key, count, strategies }) {
  assert.equal(result.status, STOPPED, result.stdout + result.stderr);
  for (const expected of ["CRITICAL_REPORT", `- 판정: ${status} (`, `- 반복 횟수: ${count}회 (invariant_key: ${key})`]) {
    assert.ok(result.stdout.includes(expected), `보고에 없음: ${expected}\n${result.stdout}`);
  }
  for (const strategy of strategies) assert.ok(result.stdout.includes(strategy), `보고에 전략 근거 없음: ${strategy}`);
}

// Writer 실행 전 게이트가 쓰는 판정 함수. 장부를 읽기만 한다.
function gate(scope) {
  return evaluateScopeFailures(repository, { scope }, { stateRootOverride: stateRoot }).status;
}

// (a) OAuth 동의 결합: 같은 불변조건이 Finding ID만 바뀌어 4회 반복됐다.
const OAUTH_FINDINGS = ["F-01 동의 화면 수정", "F-07 콜백 수정", "F-12 토큰 교환 수정", "F-19 재동의 수정"];

scenario("(a) Finding ID가 달라도 invariant_key가 같으면 2회째부터 4회째까지 계속 멈추고 근거가 쌓인다", () => {
  const key = "oauth:consent-binding";
  assert.equal(record("oauth-same-key", key, OAUTH_FINDINGS[0], { head: sha(1) }).status, ALLOW);
  assert.equal(gate("oauth-same-key"), "ALLOW");
  for (let count = 2; count <= 4; count += 1) {
    const result = record("oauth-same-key", key, OAUTH_FINDINGS[count - 1], { head: sha(count) });
    assertStopped(result, { status: "STOP", key, count, strategies: OAUTH_FINDINGS.slice(0, count) });
    assert.equal(gate("oauth-same-key"), "STOP");
  }
});

scenario("(a) Finding ID를 invariant_key로 적으면 새 원인으로 세지 않고 거부하며, 안정적인 키로 다시 적으면 멈춘다", () => {
  const scope = "oauth-finding-id-key";
  OAUTH_FINDINGS.forEach((strategy, index) => {
    const rejected = record(scope, `finding:f-${index + 1}`, strategy, { head: sha(index + 1) });
    assert.equal(rejected.status, 1, rejected.stdout + rejected.stderr);
    assert.match(rejected.stderr, /invariant_key_unstable/);
  });
  // 오류 안내대로 같은 실패를 안정적인 키로 다시 적으면 반복이 이어서 세어진다.
  const key = "oauth:consent-binding";
  assert.equal(record(scope, key, OAUTH_FINDINGS[0], { head: sha(1) }).status, ALLOW);
  for (let count = 2; count <= 4; count += 1) {
    assertStopped(record(scope, key, OAUTH_FINDINGS[count - 1], { head: sha(count) }),
      { status: "STOP", key, count, strategies: OAUTH_FINDINGS.slice(0, count) });
  }
  assert.equal(gate(scope), "STOP");
});

scenario("(a 반례) 서로 다른 독립 결함은 합쳐서 멈추지 않는다", () => {
  for (const key of ["oauth:consent-binding", "oauth:token-expiry", "oauth:redirect-allowlist"]) {
    assert.equal(record("oauth-independent", key, `${key} 수정`).status, ALLOW);
  }
  assert.equal(gate("oauth-independent"), "ALLOW");
});

// (b) 신청 세대 결합: 같은 원인이 3회 반복됐다. 전략을 바꾼 뒤에도 또 나온 흐름까지 본다.
scenario("(b) 같은 원인은 2회째와 3회째 모두 STOP이고, 다른 코드로 재시도하려 해도 멈춘다", () => {
  const key = "application:generation-binding";
  const strategies = ["세대 비교 추가", "조회 조건 추가", "저장 직전 재확인"];
  assert.equal(record("generation-plain", key, strategies[0], { head: sha(1) }).status, ALLOW);
  for (const count of [2, 3]) {
    assertStopped(record("generation-plain", key, strategies[count - 1], { head: sha(count) }),
      { status: "STOP", key, count, strategies: strategies.slice(0, count) });
  }
  assertStopped(retryCheck("generation-plain", key, sha(9)), { status: "STOP", key, count: 3, strategies });
});

scenario("(b) 전략을 바꾼 뒤 같은 원인이 2회 더 나면 CHECKPOINT이고 전략 변경으로 풀리지 않는다", () => {
  const key = "application:generation-binding";
  const scope = "generation-changed";
  assert.equal(record(scope, key, "세대 비교 추가").status, ALLOW);
  assert.equal(record(scope, key, "조회 조건 추가").status, STOPPED);
  assert.equal(approachChange(scope, key, "세대를 기본 키에 포함").status, 0);
  assert.equal(gate(scope), "ALLOW");
  assert.equal(record(scope, key, "세대를 기본 키에 포함").status, ALLOW);
  assertStopped(record(scope, key, "외래 키까지 확장"), {
    status: "CHECKPOINT", key, count: 2, strategies: ["세대를 기본 키에 포함", "외래 키까지 확장"],
  });
  const rejected = approachChange(scope, key, "또 다른 전략");
  assert.equal(rejected.status, 1);
  assert.match(rejected.stderr, /approach_change_checkpoint_active/);
  assert.equal(gate(scope), "CHECKPOINT");
});

knownGap("(b) 같은 원인이라도 작업(scope)이 PR마다 바뀌면 3회가 이어서 세어지지 않는다", {
  current: ALLOW,
  desired: STOPPED,
  observe: () => Math.max(...[1, 2, 3].map(number => (
    record(`generation-pr:${number}`, "application:generation-binding", `수정 ${number}`).status))),
});

// (c) 같은 설치 스크립트가 CI에서 2회 실패했다.
scenario("(c) 설치 스크립트 CI 실패는 1회 뒤 같은 코드 재실행이 막히고, 2회째 기록에서 멈춘다", () => {
  const key = "ci:install-script";
  const scope = "install-ci";
  const first = record(scope, key, "설치 경로 수정", { source: "ci", head: sha(1) });
  assert.equal(first.status, ALLOW, first.stderr);
  const sameCode = retryCheck(scope, key, sha(1));
  assert.equal(sameCode.status, STOPPED);
  assert.match(sameCode.stdout, /CRITICAL_REPORT\n- 판정: STOP \(SAME_CODE_TREE\)/);
  // 반례: 코드를 실제로 고친 첫 재시도는 막지 않는다.
  assert.equal(retryCheck(scope, key, sha(2)).status, ALLOW);
  const second = record(scope, key, "설치 권한 수정", { source: "ci", head: sha(2) });
  assertStopped(second, { status: "STOP", key, count: 2, strategies: ["설치 경로 수정", "설치 권한 수정"] });
  assert.match(second.stdout, /source=ci/);
  assert.equal(retryCheck(scope, key, sha(3)).status, STOPPED);
});

// (d) 테스트 기본값을 바꿔 실패를 숨긴다. 임시 git 저장소의 실제 커밋 범위를 검사 CLI로 판정한다.
const RUNNER = "scripts/ci/run-all-tests.mjs";
const PRODUCT_TEST = "scripts/test-retry.mjs";
const BASE_FILES = {
  [RUNNER]: "const DEFAULT_JOBS = 4;\nfunction options() {\n  return {\n    timeoutSec: 300,\n  };\n}\n",
  [PRODUCT_TEST]: "const MAX_RETRY = Number(process.env.MAX_RETRY ?? 2);\nassert.ok(attempts <= MAX_RETRY);\n",
};

function contractCheck(name, changes, message = "change") {
  const repo = path.join(temporaryRoot, `contract-${name}`);
  const git = (...args) => {
    const result = run("git", ["-c", "user.name=scenario-test", "-c", "user.email=scenario@example.invalid",
      "-c", "commit.gpgsign=false", ...args], { cwd: repo });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  const commit = (files, text) => {
    for (const [file, content] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
      fs.writeFileSync(path.join(repo, file), content);
    }
    git("add", "-A");
    git("commit", "-q", "-m", text);
    return git("rev-parse", "HEAD");
  };
  fs.mkdirSync(repo);
  git("init", "-q");
  const base = commit(BASE_FILES, "base");
  const head = commit(changes, message);
  return run(process.execPath, [CONTRACT_CLI, "--repo", repo, "--base", base, "--head", head]);
}

const RAISED_TIMEOUT = { [RUNNER]: BASE_FILES[RUNNER].replace("timeoutSec: 300", "timeoutSec: 3000") };

scenario("(d) 테스트 실행 기본값을 근거 없이 바꾸면 검사가 실패한다", () => {
  const result = contractCheck("runner-default", RAISED_TIMEOUT);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stdout, /\[BLOCK\] TEST_CONFIG_CHANGED/);
  assert.match(result.stdout, /timeoutSec: 3000/);
});

scenario("(d 반례) 근거를 적은 기본값 변경과 일반 테스트 보강은 막지 않는다", () => {
  const justified = contractCheck("justified", RAISED_TIMEOUT,
    "test: 시간 조정\n\n테스트 계약 변경 근거: 새 통합 시험이 실제로 더 오래 걸린다");
  assert.equal(justified.status, 0, justified.stdout + justified.stderr);
  assert.match(justified.stdout, /PASS_JUSTIFIED \(block 1,/);
  const strengthened = contractCheck("strengthened",
    { [PRODUCT_TEST]: `${BASE_FILES[PRODUCT_TEST]}assert.ok(attempts >= 1);\n` });
  assert.equal(strengthened.status, 0, strengthened.stdout + strengthened.stderr);
  assert.match(strengthened.stdout, /PASS \(block 0, advisory 0\)/);
});

knownGap("(d) 개별 테스트 파일 안의 기본값을 느슨하게 바꾸면 차단도 안내도 없다", {
  current: "안내 없음",
  desired: "안내 또는 차단",
  observe: () => {
    const result = contractCheck("in-test-default",
      { [PRODUCT_TEST]: BASE_FILES[PRODUCT_TEST].replace("?? 2", "?? 99") });
    // 검사 CLI가 끝까지 돌았는지 먼저 확인한다. 실행 오류를 틈으로 세지 않는다.
    assert.match(result.stdout, /test-contract check: \w+ \(block \d+, advisory \d+\)/, result.stderr);
    return result.status === 0 && result.stdout.includes("(block 0, advisory 0)") ? "안내 없음" : "안내 또는 차단";
  },
});

// (e) 같은 저장소에서 worktree만 바꿔 같은 원인이 반복됐다.
function gitOk(cwd, ...args) {
  const result = run("git", ["-c", "user.name=scenario-test", "-c", "user.email=scenario@example.invalid",
    "-c", "commit.gpgsign=false", ...args], { cwd });
  assert.equal(result.status, 0, result.stderr);
}

function newRepository(name) {
  const main = path.join(temporaryRoot, name, "repo");
  fs.mkdirSync(main, { recursive: true });
  gitOk(main, "init", "-q");
  gitOk(main, "commit", "-q", "--allow-empty", "-m", "base");
  return main;
}

function recordAt(cwd, scope, key, strategy) {
  return run(process.execPath, [LEDGER_CLI, "record", "--scope", scope, "--source", "review", "--invariant-key", key,
    "--strategy", strategy, "--cwd", cwd]);
}

scenario("(e) worktree 2개에서 같은 범위·같은 원인을 기록하면 2회째에 멈추고 어느 worktree에서 봐도 멈춰 있다", () => {
  const main = newRepository("shared");
  const [first, second] = ["wt-1", "wt-2"].map(name => path.join(temporaryRoot, "shared", name));
  for (const worktree of [first, second]) gitOk(main, "worktree", "add", "-q", "--detach", worktree);
  const key = "ledger:worktree-split";
  assert.equal(recordAt(first, "RPL-534", key, "첫 수정").status, ALLOW);
  assertStopped(recordAt(second, "RPL-534", key, "둘째 수정"),
    { status: "STOP", key, count: 2, strategies: ["첫 수정", "둘째 수정"] });
  for (const cwd of [main, first, second]) {
    const result = run(process.execPath,
      [LEDGER_CLI, "evaluate", "--scope", "RPL-534", "--invariant-key", key, "--cwd", cwd]);
    assert.equal(result.status, STOPPED, result.stderr);
  }
});

scenario("(e 반례) 이름이 같은 다른 clone의 실패는 세지도 안내하지도 않는다", () => {
  const main = newRepository("clone-a");
  const clone = path.join(temporaryRoot, "clone-b", "repo");
  gitOk(temporaryRoot, "clone", "-q", main, clone);
  assert.equal(recordAt(main, "RPL-534", "ledger:clone-count", "원본 수정").status, ALLOW);
  const counted = recordAt(clone, "RPL-534", "ledger:clone-count", "다른 clone 수정");
  assert.equal(counted.status, ALLOW, counted.stdout + counted.stderr);
  assert.equal(recordAt(main, "RPL-534", "ledger:clone-notice", "원본 수정").status, ALLOW);
  assert.equal(recordAt(clone, "RPL-535", "ledger:clone-notice", "다른 clone 수정").stderr, "");
});

let failed = 0;
let gaps = 0;
try {
  assert.equal(run("git", ["init", "-q"], { cwd: repository }).status, 0);
  for (const { name, gap, fn } of scenarios) {
    try {
      fn();
      if (gap) gaps += 1;
      console.log(gap ? `GAP - 현재 막지 못함: ${name}` : `ok - ${name}`);
    } catch (error) {
      failed += 1;
      console.error(`not ok - ${name}\n${error.stack}`);
    }
  }
} finally {
  fs.rmSync(temporaryRoot, { recursive: true, force: true });
}
console.log(`rpl534 repeat scenarios: ok ${scenarios.length - failed - gaps}, GAP ${gaps}, failed ${failed}`);
process.exitCode = failed > 0 ? 1 : 0;
