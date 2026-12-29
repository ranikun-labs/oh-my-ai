#!/usr/bin/env node
// RPL-647: DEV Lambda 자동 배포 호출 workflow를 YAML 구조로 검사한다. AWS·네트워크를 부르지 않는다.
// 검사: 트리거(dev push만), 최상위·작업별 권한, secrets 없음, 작업 목록과 needs, 스위치 조건, 고정 SHA,
// 시험 작업이 baseline-all-tests.yml과 같은 명령을 같은 checkout 깊이·Node 버전으로 돌리는지,
// 빌드 한 번·같은 커밋, 재사용 워크플로 입력, summary의 실패 조건.
// 전제: 시험 실행 전에 npm ci --prefix .github/ci/yaml --ignore-scripts 가 끝나 있어야 한다(baseline과 같다).
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WF_REL = ".github/workflows/dev-lambda-auto-deploy.yml";
const BASE_REL = ".github/workflows/baseline-all-tests.yml";
const DOC_REL = "server/deploy/README.md";
const ROLLBACK_REL = ".github/workflows/dev-lambda-rollback.yml";
const REUSABLE_PIN = "ranikun-labs/platform-infra/.github/workflows/dev-lambda-release.yml@412c089e18b2f91de3cac9dcca904140fddd0448";
const WF_TEXT = fs.readFileSync(path.join(ROOT, WF_REL), "utf8");
const BASE_TEXT = fs.readFileSync(path.join(ROOT, BASE_REL), "utf8");
const DOC = fs.readFileSync(path.join(ROOT, DOC_REL), "utf8");

let YAML;
try {
  YAML = createRequire(path.join(ROOT, ".github/ci/yaml/package.json"))("yaml");
} catch {
  throw new Error("yaml 파서가 없다. npm ci --prefix .github/ci/yaml --ignore-scripts --no-audit --no-fund 를 먼저 실행한다.");
}
const wf = YAML.parse(WF_TEXT);
const base = YAML.parse(BASE_TEXT);
const rb = YAML.parse(fs.readFileSync(path.join(ROOT, ROLLBACK_REL), "utf8"));

const REUSABLE = REUSABLE_PIN;
const SWITCH = "vars.DEV_LAMBDA_RELEASE_ENABLED == 'true'";
const GUARD = ["github.repository == 'ranikun-labs/oh-my-ai'", "github.event_name == 'push'", "github.ref == 'refs/heads/dev'"];
const JOBS = ["test", "build-oauth", "build-mcp", "release-oauth", "release-mcp", "summary"];
const needsOf = (job) => [job.needs ?? []].flat();
const ifOf = (job) => String(job.if ?? "");
const runs = (job) => (job.steps ?? []).map((s) => s.run).filter(Boolean);
const uses = (job) => (job.steps ?? []).map((s) => s.uses).filter(Boolean);
const readOnly = { contents: "read" };

test("트리거는 dev push 하나뿐이다 (PR·fork·수동 실행 경로 없음)", () => {
  assert.deepEqual(wf.on, { push: { branches: ["dev"] } });
});

test("최상위 permissions는 비어 있고, 작업 목록이 정해진 것과 같다", () => {
  assert.deepEqual(wf.permissions, {});
  assert.deepEqual(Object.keys(wf.jobs).sort(), [...JOBS].sort());
});

test("작업별 권한: id-token 쓰기는 release 작업에만, 나머지는 contents read만", () => {
  for (const [name, job] of Object.entries(wf.jobs)) {
    if (name.startsWith("release-")) {
      assert.deepEqual(job.permissions, { contents: "read", actions: "read", "id-token": "write" }, name);
    } else {
      assert.deepEqual(job.permissions, readOnly, name);
    }
  }
});

test("secrets를 넘기지 않는다 (secrets 키·inherit·secrets 참조 없음)", () => {
  // 주석을 뺀 실제 YAML 값만 본다(주석 속 설명 문구는 검사 대상이 아니다).
  const body = JSON.stringify(wf);
  assert.doesNotMatch(body, /"secrets"/);
  assert.doesNotMatch(body, /inherit/);
  assert.doesNotMatch(body, /secrets\./);
});

test("호출자 작업에 environment를 두지 않는다 (환경은 재사용 워크플로가 지정한다)", () => {
  for (const job of Object.values(wf.jobs)) assert.equal(job.environment, undefined);
});

test("모든 uses는 40자리 SHA로 고정하고, 재사용 워크플로는 정본 커밋이다", () => {
  const all = Object.values(wf.jobs).flatMap((j) => [j.uses, ...uses(j)]).filter(Boolean);
  assert.ok(all.length >= 6);
  for (const u of all) assert.match(u, /^[\w.-]+\/[\w.-]+(\/[\w./-]+)?@[0-9a-f]{40}$/, u);
  assert.equal(wf.jobs["release-oauth"].uses, REUSABLE);
  assert.equal(wf.jobs["release-mcp"].uses, REUSABLE);
});

test("스위치 조건과 저장소·이벤트·dev 조건이 시험·빌드·배포·summary 작업 모두에 있다", () => {
  for (const name of ["test", "build-oauth", "build-mcp", "release-oauth", "release-mcp"]) {
    const cond = ifOf(wf.jobs[name]);
    assert.ok(cond.includes(SWITCH), `${name}: 스위치 조건`);
    for (const g of GUARD) assert.ok(cond.includes(g), `${name}: ${g}`);
  }
  assert.match(ifOf(wf.jobs.summary), /always\(\)/);
  for (const g of GUARD) assert.ok(ifOf(wf.jobs.summary).includes(g), `summary: ${g}`);
});

test("경로 필터가 없다: changes 작업도 paths 조건도 없다", () => {
  assert.equal(wf.jobs.changes, undefined);
  assert.doesNotMatch(WF_TEXT, /paths/);
  assert.doesNotMatch(WF_TEXT, /dev-lambda-changed/);
  assert.equal(fs.existsSync(path.join(ROOT, "scripts/deploy/dev-lambda-changed.sh")), false);
});

test("needs 구조: 시험 → 빌드(각 함수) → 배포(각 함수, 자기 빌드만) → summary", () => {
  assert.deepEqual(needsOf(wf.jobs.test), []);
  assert.deepEqual(needsOf(wf.jobs["build-oauth"]), ["test"]);
  assert.deepEqual(needsOf(wf.jobs["build-mcp"]), ["test"]);
  assert.deepEqual(needsOf(wf.jobs["release-oauth"]), ["build-oauth"]);
  assert.deepEqual(needsOf(wf.jobs["release-mcp"]), ["build-mcp"]);
  assert.deepEqual([...needsOf(wf.jobs.summary)].sort(), ["build-mcp", "build-oauth", "release-mcp", "release-oauth", "test"]);
});

test("시험 작업은 baseline-all-tests.yml의 run-all-tests 작업과 같은 명령·checkout 깊이·Node 버전을 쓴다", () => {
  const baseJob = base.jobs["run-all-tests"];
  assert.ok(baseJob, "baseline의 run-all-tests 작업을 찾아야 한다");
  const ours = wf.jobs.test;
  const baseRuns = runs(baseJob);
  // 시험 명령이 baseline에 있는지 줄 단위로 대조한다(PR 전용 단계 제외).
  for (const r of runs(ours)) {
    assert.ok(baseRuns.includes(r), `baseline에 없는 명령: ${r}`);
  }
  assert.ok(runs(ours).includes("node scripts/ci/run-all-tests.mjs --timeout 300"));
  assert.ok(runs(ours).includes("git branch --force master origin/master"));
  // checkout 깊이와 Node 버전
  const baseCheckout = baseJob.steps.find((s) => String(s.uses ?? "").startsWith("actions/checkout@"));
  const ourCheckout = ours.steps.find((s) => String(s.uses ?? "").startsWith("actions/checkout@"));
  assert.equal(ourCheckout.with["fetch-depth"], baseCheckout.with["fetch-depth"]);
  assert.equal(ourCheckout.with.ref, "${{ github.sha }}");
  const nodeOf = (job) => String(job.steps.find((s) => String(s.uses ?? "").startsWith("actions/setup-node@")).with["node-version"]);
  assert.equal(nodeOf(ours), nodeOf(baseJob));
  assert.equal(nodeOf(ours), "22");
  // 환경 변수(F4 RPL-95 경로)도 같다
  const baseEnv = baseJob.steps.find((s) => s.run === "node scripts/ci/run-all-tests.mjs --timeout 300").env;
  const ourEnv = ours.steps.find((s) => s.run === "node scripts/ci/run-all-tests.mjs --timeout 300").env;
  assert.deepEqual(ourEnv, baseEnv);
  assert.equal(ours["timeout-minutes"], baseJob["timeout-minutes"]);
});

test("빌드는 시험과 같은 커밋을 쓰고 빌더 출력 manifest를 아티팩트로 넘긴다", () => {
  for (const name of ["build-oauth", "build-mcp"]) {
    const co = wf.jobs[name].steps.find((s) => String(s.uses ?? "").startsWith("actions/checkout@"));
    assert.equal(co.with.ref, "${{ github.sha }}", name);
    assert.ok(runs(wf.jobs[name]).some((r) => /scripts\/deploy\/build-lambda-zip\.sh --product (oauth|mcp) --out "\$out\/devai-(oauth|mcp)\.zip" > "\$out\/manifest\.txt"/.test(r)), name);
    const up = wf.jobs[name].steps.find((s) => String(s.uses ?? "").startsWith("actions/upload-artifact@"));
    assert.equal(up.uses, "actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02");
    assert.equal(up.with["if-no-files-found"], "error");
    for (const r of runs(wf.jobs[name])) assert.doesNotMatch(r, /BUILD_PACKAGE_SKIP_NPM/);
  }
});

test("재사용 워크플로 입력: 제품 키, test_sha = 호출 커밋, 아티팩트 이름·해시, 보수적 형식 변경 표시", () => {
  const cases = [
    ["release-oauth", "devai-oauth", "build-oauth", "DEV_LAMBDA_DEVAI_OAUTH"],
    ["release-mcp", "devai-mcp", "build-mcp", "DEV_LAMBDA_DEVAI_MCP"],
  ];
  for (const [job, product, build, prefix] of cases) {
    const w = wf.jobs[job].with;
    assert.equal(w.product, product);
    assert.equal(w.mode, "release");
    assert.equal(w.test_sha, "${{ github.sha }}");
    assert.equal(w.artifact_name, `dev-lambda-${product}`);
    assert.equal(w.artifact_sha256, `\${{ needs.${build}.outputs.package_sha256 }}`);
    assert.equal(w.migration_path_regex, `\${{ vars.${prefix}_DB_PATH_REGEX }}`);
    assert.equal(w.db_applied_sha_ssm_parameter, `\${{ vars.${prefix}_DB_APPLIED_SHA_PARAMETER }}`);
    assert.equal(w.db_or_format_change, "true");
    assert.equal(w.release_confirm_config_diff, undefined, "설정 차이 확인은 사람이 켠다(기본 false)");
    assert.equal(w.rollback_version, undefined);
    assert.equal(w.rollback_confirm_config_diff, undefined);
  }
});

test("OAuth와 MCP는 서로 needs가 없다 (한쪽 실패가 다른 쪽 작업을 막지 않는다)", () => {
  for (const [name, other] of [["build-oauth", "build-mcp"], ["build-mcp", "build-oauth"], ["release-oauth", "release-mcp"], ["release-mcp", "release-oauth"]]) {
    assert.ok(!needsOf(wf.jobs[name]).includes(other), `${name}는 ${other}에 묶이지 않는다`);
  }
});

test("동시 실행 취소 금지: 호출자 concurrency가 없고, 재사용 워크플로와 그룹 이름이 겹치지 않는다", () => {
  assert.equal(wf.concurrency, undefined);
  for (const job of Object.values(wf.jobs)) assert.equal(job.concurrency, undefined);
  assert.doesNotMatch(WF_TEXT, /cancel-in-progress:\s*true/);
  assert.doesNotMatch(WF_TEXT, /dev-lambda-release-/);
});

test("run 본문에 ${{ }} 식이 없다 (값은 env로만 전달)", () => {
  for (const job of Object.values(wf.jobs)) {
    for (const r of runs(job)) assert.doesNotMatch(r, /\$\{\{/, r.split("\n")[0]);
  }
});

test("summary: 분류는 classify 스크립트가 하고, 스위치 꺼짐은 SKIPPED, 시험·빌드 실패·취소는 실패 이유와 함께 FAILED", () => {
  const sumRun = runs(wf.jobs.summary).join("\n");
  assert.match(sumRun, /scripts\/deploy\/dev-lambda-classify\.sh "\$result" "\$state"/);
  assert.match(sumRun, /cls=SKIPPED; text="배포 안 함 \(스위치 꺼짐, 배포 성공 아님\)"/);
  assert.match(sumRun, /같은 파일이 이미 배포돼 있어 새로 배포하지 않음/);
  assert.match(sumRun, /cls=FAILED; text="시험 작업 결과 \$TEST_RESULT 때문에 배포하지 않음"/);
  assert.match(sumRun, /cls=FAILED; text="ZIP 빌드 작업 결과 \$build 때문에 배포하지 않음"/);
  assert.match(sumRun, /\[\[ "\$cls" == "BLOCKED" \|\| "\$cls" == "FAILED" \]\] && fail=1/);
  assert.match(sumRun, /exit "\$fail"/);
  assert.match(sumRun, /그 커밋의 실행이 두 함수를 모두 다시 확인한다/);
  assert.equal(wf.jobs.summary.env.TEST_RESULT, "${{ needs.test.result }}");
});

test("운영 문서 절: 켜는 조건, 순서, 되돌리기, 확인 방법, 결과 표시, 변수 위치", () => {
  const i = DOC.indexOf("## DEV Lambda 자동 배포");
  assert.ok(i >= 0, "운영 문서에 'DEV Lambda 자동 배포' 절 필요");
  const sec = DOC.slice(i).split(/\n## /)[0];
  for (const key of ["켜는 조건", "켜는 순서", "되돌리기", "확인 방법", "결과 표시"]) assert.ok(sec.includes(key), `절에 '${key}' 필요`);
  for (const k of ["SUCCESS", "SKIPPED", "BLOCKED", "FAILED"]) assert.ok(sec.includes(k), `결과 표시 ${k}`);
  assert.match(sec, /DEV Lambda rollback \(manual\)/);
  assert.match(sec, /dev-lambda-rollback\.yml/);
  assert.match(sec, /dev-lambda-release-devai-oauth/);
  assert.match(sec, /dev-lambda-release-devai-mcp/);
  assert.match(sec, /공용 환경 `dev-lambda`/);
  assert.match(sec, /배포마다 검토자 승인은 없다/);
  assert.match(sec, /스위치를 끈 상태에서 되돌려야/);
  assert.match(sec, /docs\/dev-lambda-release\.md\)/);
  assert.match(sec, /already_deployed/);
  assert.match(sec, /already_at_target/);
  assert.match(sec, /스위치보다 먼저 만든다/);
});

test("되돌리기 workflow: dispatch 전용, dev 한정, 제품 선택 두 개, mode=rollback, 같은 고정 커밋, 같은 스위치", () => {
  const rb = YAML.parse(fs.readFileSync(path.join(ROOT, ROLLBACK_REL), "utf8"));
  assert.deepEqual(Object.keys(rb.on), ["workflow_dispatch"]);
  const inp = rb.on.workflow_dispatch.inputs;
  assert.deepEqual(inp.product.options, ["devai-oauth", "devai-mcp"]);
  assert.equal(inp.product.type, "choice");
  assert.equal(inp.rollback_version.required, true);
  assert.equal(inp.reason.required, true);
  assert.deepEqual(Object.keys(inp).sort(), ["confirm_config_diff", "product", "reason", "rollback_version"]);
  assert.deepEqual(rb.permissions, {});
  const v = rb.jobs.validate;
  assert.match(String(v.if), /github\.event_name == 'workflow_dispatch'/);
  assert.match(fs.readFileSync(path.join(ROOT, ROLLBACK_REL), "utf8"), /되돌리지 않았다 \(스위치 꺼짐\)/);
  assert.match(String(v.if), /github\.ref == 'refs\/heads\/dev'/);
  const r = rb.jobs.rollback;
  assert.equal(r.uses, REUSABLE);
  assert.deepEqual(r.needs, "validate");
  assert.equal(r.with.mode, "rollback");
  assert.equal(r.with.product, "${{ needs.validate.outputs.product }}");
  assert.equal(r.with.rollback_version, "${{ needs.validate.outputs.rollback_version }}");
  assert.equal(r.with.test_sha, undefined);
  assert.equal(r.with.artifact_name, undefined);
  assert.deepEqual(r.permissions, { contents: "read", actions: "read", "id-token": "write" });
  assert.ok(String(r.if).includes(SWITCH), "배포와 같은 스위치");
  for (const g of GUARD.slice(0, 1)) assert.ok(String(r.if).includes(g));
  assert.match(String(r.if), /github\.event_name == 'workflow_dispatch'/);
  for (const [name, job] of Object.entries(rb.jobs)) {
    assert.equal(job.secrets, undefined, name);
    if (name !== "rollback") assert.deepEqual(job.permissions, readOnly, name);
  }
  // 입력은 run 본문에 식으로 들어가지 않고 env로만 전달된다
  for (const job of Object.values(rb.jobs)) for (const rr of runs(job)) assert.doesNotMatch(rr, /\$\{\{/);
  const vr = runs(v).join("\n");
  assert.match(vr, /\^\[1-9\]\[0-9\]\{0,8\}\$/, "버전 형식 검사");
  assert.match(vr, /\^\[\^\[:cntrl:\]\]\{1,200\}\$/, "사유 한 줄·길이 검사");
  assert.match(vr, /devai-oauth\|devai-mcp\)/);
});

test("되돌리기 workflow에 배포 workflow와 같은 pin, 같은 concurrency 이름 충돌 없음", () => {
  const rbText = fs.readFileSync(path.join(ROOT, ROLLBACK_REL), "utf8");
  assert.doesNotMatch(rbText, /dev-lambda-release-/);
  assert.doesNotMatch(rbText, /cancel-in-progress:\s*true/);
  for (const u of [...rbText.matchAll(/uses:\s*(\S+)/g)].map((m) => m[1])) {
    assert.match(u, /@[0-9a-f]{40}$/, u);
  }
});

// MAJOR-A: 저장소 스크립트를 부르는 작업은 그보다 앞서 같은 커밋을 checkout한다.
test("저장소 스크립트를 부르는 모든 작업은 그보다 앞선 checkout 단계가 있다", () => {
  for (const file of [WF_REL, ROLLBACK_REL]) {
    const doc = YAML.parse(fs.readFileSync(path.join(ROOT, file), "utf8"));
    for (const [name, job] of Object.entries(doc.jobs)) {
      const steps = job.steps ?? [];
      const callIdx = steps.findIndex((s) => /scripts\//.test(String(s.run ?? "")));
      if (callIdx < 0) continue;
      const coIdx = steps.findIndex((s) => String(s.uses ?? "").startsWith("actions/checkout@"));
      assert.ok(coIdx >= 0 && coIdx < callIdx, `${file} ${name}: 스크립트 호출 앞에 checkout이 없다`);
      const co = steps[coIdx];
      assert.equal(co.with.ref, "${{ github.sha }}", `${file} ${name}: 같은 커밋 checkout`);
      assert.equal(co.with["persist-credentials"], false, `${file} ${name}: 자격 증명 유지 금지`);
    }
  }
});

// 실제 실행 시험: 요약 본문을 저장소 분류 스크립트만 있는 임시 체크아웃에서 돌린다.
function runSummaryStep(doc, jobName, stepName, env) {
  const step = doc.jobs[jobName].steps.find((s) => s.name === stepName);
  assert.ok(step, `${jobName}의 '${stepName}' 단계`);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dl-summary-"));
  fs.mkdirSync(path.join(dir, "scripts/deploy"), { recursive: true });
  fs.copyFileSync(CLASSIFY, path.join(dir, "scripts/deploy/dev-lambda-classify.sh"));
  const sumFile = path.join(dir, "summary.md");
  const r = spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", step.run], {
    cwd: dir,
    encoding: "utf8",
    env: { PATH: process.env.PATH, GITHUB_STEP_SUMMARY: sumFile, ...env },
  });
  const summary = fs.existsSync(sumFile) ? fs.readFileSync(sumFile, "utf8") : "";
  fs.rmSync(dir, { recursive: true, force: true });
  return { status: r.status, out: r.stdout + r.stderr, summary };
}
const AUTO_OK = { SWITCH: "true", HOLD: "", TEST_RESULT: "success", OAUTH_BUILD: "success", MCP_BUILD: "success" };
const autoEnv = (over) => ({ ...AUTO_OK, OAUTH_RESULT: "success", MCP_RESULT: "success", OAUTH_STATE: "", MCP_STATE: "", ...over });

test("요약 실행: 배포 완료는 SUCCESS 줄, 종료 0", () => {
  const r = runSummaryStep(wf, "summary", "Report each function separately", autoEnv({ OAUTH_STATE: "deployed", MCP_STATE: "deployed" }));
  assert.equal(r.status, 0, r.out);
  assert.match(r.summary, /devai-oauth: SUCCESS/);
  assert.match(r.summary, /devai-mcp: SUCCESS/);
});

test("요약 실행: 같은 파일 이미 배포(already_deployed)는 SKIPPED 줄, 종료 0, 배포 성공이라고 적지 않는다", () => {
  const r = runSummaryStep(wf, "summary", "Report each function separately", autoEnv({ OAUTH_STATE: "already_deployed", MCP_STATE: "deployed" }));
  assert.equal(r.status, 0, r.out);
  assert.match(r.summary, /devai-oauth: SKIPPED — 같은 파일이 이미 배포돼 있어 새로 배포하지 않음/);
  assert.doesNotMatch(r.summary, /devai-oauth: SUCCESS/);
});

test("요약 실행: 쓰기 전 거절(빈 상태, 작업 실패)은 BLOCKED 줄, 종료 1", () => {
  const r = runSummaryStep(wf, "summary", "Report each function separately", autoEnv({ OAUTH_RESULT: "failure", OAUTH_STATE: "", MCP_STATE: "deployed" }));
  assert.equal(r.status, 1, r.out);
  assert.match(r.summary, /devai-oauth: BLOCKED/);
});

test("요약 실행: 확인 실패(deployed_unverified)는 FAILED 줄, 종료 1", () => {
  const r = runSummaryStep(wf, "summary", "Report each function separately", autoEnv({ OAUTH_RESULT: "failure", OAUTH_STATE: "deployed_unverified", MCP_STATE: "deployed" }));
  assert.equal(r.status, 1, r.out);
  assert.match(r.summary, /devai-oauth: FAILED/);
});

test("요약 실행: 스위치 꺼짐은 SKIPPED '배포 안 함', 종료 0", () => {
  // 스위치가 꺼지면 배포 작업은 if에서 건너뛰어져 결과가 skipped다.
  const r = runSummaryStep(wf, "summary", "Report each function separately", autoEnv({ SWITCH: "", OAUTH_RESULT: "skipped", MCP_RESULT: "skipped" }));
  assert.equal(r.status, 0, r.out);
  assert.match(r.summary, /devai-oauth: SKIPPED — 배포 안 함 \(스위치 꺼짐/);
});

const SKIPPED_ALL = { OAUTH_RESULT: "skipped", OAUTH_STATE: "", MCP_RESULT: "skipped", MCP_STATE: "", TEST_RESULT: "skipped", OAUTH_BUILD: "skipped", MCP_BUILD: "skipped" };
test("요약 실행: 보류 true이고 배포가 건너뛰어졌으면 SKIPPED '보류 중', 종료 0 (되돌리기와 무관)", () => {
  const r = runSummaryStep(wf, "summary", "Report each function separately", autoEnv({ ...SKIPPED_ALL, HOLD: "true" }));
  assert.equal(r.status, 0, r.out);
  assert.match(r.summary, /devai-mcp: SKIPPED — 보류 중 \(DEV_LAMBDA_AUTO_DEPLOY_HOLD=true\)/);
});

test("요약 실행: 보류 값이 true·false·빈 값이 아니고 배포가 건너뛰어졌으면 안전하게 보류로 처리, 종료 0", () => {
  const r = runSummaryStep(wf, "summary", "Report each function separately", autoEnv({ ...SKIPPED_ALL, HOLD: "yes" }));
  assert.equal(r.status, 0, r.out);
  assert.match(r.summary, /devai-oauth: SKIPPED — 보류 \(DEV_LAMBDA_AUTO_DEPLOY_HOLD 값이/);
  assert.doesNotMatch(r.summary, /SUCCESS/);
});

// MAJOR-C: 배포 작업의 실제 결과가 스위치·보류 현재 값보다 먼저다.
test("요약 실행: 보류 true + 실제 배포 deployed는 SUCCESS, 종료 0 (보류 문구로 가리지 않는다)", () => {
  const r = runSummaryStep(wf, "summary", "Report each function separately", autoEnv({ HOLD: "true", OAUTH_STATE: "deployed", MCP_STATE: "deployed" }));
  assert.equal(r.status, 0, r.out);
  assert.match(r.summary, /devai-oauth: SUCCESS/);
  assert.match(r.summary, /devai-mcp: SUCCESS/);
  assert.doesNotMatch(r.summary, /보류/);
});

test("요약 실행: 보류 true + 실제 배포 failed_manual_required는 FAILED, 종료 1", () => {
  const r = runSummaryStep(wf, "summary", "Report each function separately", autoEnv({ HOLD: "true", OAUTH_RESULT: "failure", OAUTH_STATE: "failed_manual_required", MCP_STATE: "deployed" }));
  assert.equal(r.status, 1, r.out);
  assert.match(r.summary, /devai-oauth: FAILED/);
  assert.doesNotMatch(r.summary, /devai-oauth: SKIPPED/);
});

test("요약 실행: 대소문자만 다른 'False' + 실제 배포 deployed는 SUCCESS (배포 조건과 같은 비교)", () => {
  const r = runSummaryStep(wf, "summary", "Report each function separately", autoEnv({ HOLD: "False", OAUTH_STATE: "deployed", MCP_STATE: "deployed" }));
  assert.equal(r.status, 0, r.out);
  assert.match(r.summary, /devai-oauth: SUCCESS/);
});

test("요약 실행: 스위치를 도중에 끔 + 실제 배포 deployed는 SUCCESS (스위치 꺼짐으로 가리지 않는다)", () => {
  const r = runSummaryStep(wf, "summary", "Report each function separately", autoEnv({ SWITCH: "", OAUTH_STATE: "deployed", MCP_STATE: "deployed" }));
  assert.equal(r.status, 0, r.out);
  assert.match(r.summary, /devai-oauth: SUCCESS/);
  assert.doesNotMatch(r.summary, /스위치 꺼짐/);
});

test("요약 실행: 보류 true + 빌드 실패 + 배포 건너뜀은 FAILED, 종료 1 (보류가 실패를 가리지 않는다)", () => {
  const r = runSummaryStep(wf, "summary", "Report each function separately", autoEnv({ ...SKIPPED_ALL, HOLD: "true", OAUTH_BUILD: "failure" }));
  assert.equal(r.status, 1, r.out);
  assert.match(r.summary, /devai-oauth: FAILED — ZIP 빌드 작업 결과 failure/);
});

test("요약 실행: 시험 실패 + 스위치 꺼짐 + 배포 건너뜀은 FAILED, 종료 1", () => {
  const r = runSummaryStep(wf, "summary", "Report each function separately", autoEnv({ ...SKIPPED_ALL, SWITCH: "", TEST_RESULT: "failure" }));
  assert.equal(r.status, 1, r.out);
  assert.match(r.summary, /devai-oauth: FAILED — 시험 작업 결과 failure/);
});

// 불변식(전체 조합): 배포 결과가 skipped가 아니면 스위치·보류 문구로 적지 않는다. skipped이면 성공으로 적지 않는다.
const expectedClass = (res, st) => {
  if (st === "") return res === "failure" ? "BLOCKED" : "FAILED";
  if (res === "success") return st === "deployed" ? "SUCCESS" : "SKIPPED";
  return "FAILED";
};
test("불변식: 스위치·보류·배포 결과·시험 결과의 전체 조합에서 분류와 종료 코드가 규칙대로 나온다", () => {
  let n = 0;
  for (const sw of ["true", "TRUE", ""]) {
    for (const hold of ["", "false", "TRUE", "x"]) {
      for (const tb of ["ok", "test-failure", "build-failure"]) {
        const combos = tb === "ok"
          ? ["success", "failure", "cancelled", "skipped"].flatMap((res) => (res === "skipped" ? [["skipped", ""]] : ["deployed", "already_deployed", "superseded", ""].map((st) => [res, st])))
          : [["skipped", ""]];
        for (const [res, st] of combos) {
          n += 1;
          const env = autoEnv({
            SWITCH: sw, HOLD: hold,
            TEST_RESULT: tb === "test-failure" ? "failure" : "success",
            OAUTH_BUILD: tb === "build-failure" ? "failure" : "success",
            MCP_BUILD: tb === "build-failure" ? "failure" : "success",
            OAUTH_RESULT: res, OAUTH_STATE: st, MCP_RESULT: res, MCP_STATE: st,
          });
          const r = runSummaryStep(wf, "summary", "Report each function separately", env);
          const label = `스위치=${sw} 보류=${hold} 시험·빌드=${tb} 배포=${res}/${st}`;
          for (const name of ["devai-oauth", "devai-mcp"]) {
            const line = r.summary.split("\n").find((l) => l.startsWith(`- ${name}: `)) ?? "";
            const m = /: (SUCCESS|SKIPPED|BLOCKED|FAILED) —/.exec(line);
            assert.ok(m, `${label} ${name}: 분류 줄 없음\n${r.out}`);
            const cls = m[1];
            if (res !== "skipped") {
              assert.doesNotMatch(line, /보류|스위치 꺼짐/, `${label} ${name}: 실제 결과를 보류·스위치 문구로 가림`);
              assert.equal(cls, expectedClass(res, st), `${label} ${name}`);
            } else {
              assert.notEqual(cls, "SUCCESS", `${label} ${name}: 건너뜀을 성공으로 적음`);
              if (tb !== "ok") assert.equal(cls, "FAILED", `${label} ${name}`);
              else if (sw.toLowerCase() !== "true") assert.equal(cls, "SKIPPED", `${label} ${name}`);
              else if (hold.toLowerCase() === "true" || (hold !== "" && hold.toLowerCase() !== "false")) assert.equal(cls, "SKIPPED", `${label} ${name}`);
              else assert.equal(cls, "FAILED", `${label} ${name}`);
            }
          }
          const bad = /: (FAILED|BLOCKED) —/.test(r.summary);
          assert.equal(r.status, bad ? 1 : 0, `${label}: 종료 코드 (${r.out})`);
        }
      }
    }
  }
  assert.ok(n > 100, `조합 수 ${n}`);
});

// 되돌리기 요약도 실제 결과가 스위치 현재 값보다 먼저다.
test("되돌리기 요약 실행: 스위치를 도중에 끔 + 실제 되돌리기 rolled_back은 SUCCESS, 종료 0", () => {
  const r = runSummaryStep(rb, "summary", "Classify the rollback result", rbEnv({ SWITCH: "" }));
  assert.equal(r.status, 0, r.out);
  assert.match(r.summary, /결과: SUCCESS/);
});

// 되돌리기 요약 실행 시험: 값마다 한 줄씩
const rbEnv = (over) => ({ SWITCH: "true", VALIDATE_RESULT: "success", ROLLBACK_RESULT: "success", ROLLBACK_STATE: "rolled_back", ...over });
test("되돌리기 요약 실행: rolled_back은 SUCCESS, 종료 0", () => {
  const r = runSummaryStep(rb, "summary", "Classify the rollback result", rbEnv({}));
  assert.equal(r.status, 0, r.out);
  assert.match(r.summary, /결과: SUCCESS — 되돌리기 완료/);
});
test("되돌리기 요약 실행: already_at_target은 SKIPPED '이미 그 버전임. 되돌리지 않음', 종료 0", () => {
  const r = runSummaryStep(rb, "summary", "Classify the rollback result", rbEnv({ ROLLBACK_STATE: "already_at_target" }));
  assert.equal(r.status, 0, r.out);
  assert.match(r.summary, /결과: SKIPPED — 이미 그 버전임\. 되돌리지 않음/);
});
test("되돌리기 요약 실행: 스위치 꺼짐은 SKIPPED '되돌리지 않았다', 종료 0", () => {
  const r = runSummaryStep(rb, "summary", "Classify the rollback result", rbEnv({ SWITCH: "", ROLLBACK_RESULT: "skipped", ROLLBACK_STATE: "" }));
  assert.equal(r.status, 0, r.out);
  assert.match(r.summary, /결과: SKIPPED — 되돌리지 않았다 \(스위치 꺼짐\)/);
});
test("되돌리기 요약 실행: blocked_db_migration은 BLOCKED, 종료 1", () => {
  const r = runSummaryStep(rb, "summary", "Classify the rollback result", rbEnv({ ROLLBACK_RESULT: "failure", ROLLBACK_STATE: "blocked_db_migration" }));
  assert.equal(r.status, 1, r.out);
  assert.match(r.summary, /결과: BLOCKED/);
});
test("되돌리기 요약 실행: reverted는 FAILED, 종료 1", () => {
  const r = runSummaryStep(rb, "summary", "Classify the rollback result", rbEnv({ ROLLBACK_RESULT: "failure", ROLLBACK_STATE: "reverted" }));
  assert.equal(r.status, 1, r.out);
  assert.match(r.summary, /결과: FAILED/);
});

// 보류 변수: 실제 배포 호출 직전 조건에서도 본다(작업 시작 시 한 번이 아님).
test("보류: 배포 관련 다섯 작업 조건이 모두 보류 변수(빈 값 또는 false)를 확인한다", () => {
  const hold = "(vars.DEV_LAMBDA_AUTO_DEPLOY_HOLD == '' || vars.DEV_LAMBDA_AUTO_DEPLOY_HOLD == 'false')";
  for (const name of ["test", "build-oauth", "build-mcp", "release-oauth", "release-mcp"]) {
    assert.ok(String(wf.jobs[name].if).includes(hold), `${name}: 보류 조건`);
  }
  assert.ok(!String(wf.jobs.summary.if).includes("DEV_LAMBDA_AUTO_DEPLOY_HOLD"));
  assert.equal(wf.jobs.summary.env.HOLD, "${{ vars.DEV_LAMBDA_AUTO_DEPLOY_HOLD }}");
});

test("보류: 되돌리기 workflow는 보류 변수를 보지 않는다", () => {
  assert.doesNotMatch(fs.readFileSync(path.join(ROOT, ROLLBACK_REL), "utf8"), /DEV_LAMBDA_AUTO_DEPLOY_HOLD/);
});

// 결과 분류: 값마다 하나씩
const CLASSIFY = path.join(ROOT, "scripts/deploy/dev-lambda-classify.sh");
const classify = (result, state) => {
  const r = spawnSync("bash", [CLASSIFY, result, state], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
};
test("분류: deployed는 SUCCESS", () => assert.equal(classify("success", "deployed"), "SUCCESS"));
test("분류: already_deployed(작업 성공)는 SKIPPED, 실패가 아니고 배포 성공이라고 적지 않는다", () => assert.equal(classify("success", "already_deployed"), "SKIPPED"));
test("분류: rolled_back은 SUCCESS", () => assert.equal(classify("success", "rolled_back"), "SUCCESS"));
test("분류: already_at_target(작업 성공)은 SKIPPED", () => assert.equal(classify("success", "already_at_target"), "SKIPPED"));
test("분류: superseded(작업 성공)는 SKIPPED, 성공이 아니다", () => assert.equal(classify("success", "superseded"), "SKIPPED"));
test("분류: superseded라도 작업이 실패면 FAILED", () => assert.equal(classify("failure", "superseded"), "FAILED"));
test("분류: blocked_db_migration(작업 실패)은 BLOCKED", () => assert.equal(classify("failure", "blocked_db_migration"), "BLOCKED"));
test("분류: deployed_unverified는 FAILED", () => assert.equal(classify("failure", "deployed_unverified"), "FAILED"));
test("분류: reverted는 FAILED", () => assert.equal(classify("failure", "reverted"), "FAILED"));
test("분류: failed_manual_required는 FAILED", () => assert.equal(classify("failure", "failed_manual_required"), "FAILED"));
test("분류: 빈 상태 + 작업 실패(쓰기 전 거절)는 BLOCKED", () => assert.equal(classify("failure", ""), "BLOCKED"));
test("분류: 빈 상태 + 작업 성공은 성공으로 보지 않고 FAILED", () => assert.equal(classify("success", ""), "FAILED"));
test("분류: 빈 상태 + 작업 취소는 FAILED", () => assert.equal(classify("cancelled", ""), "FAILED"));
test("분류: 모르는 상태 값은 FAILED", () => assert.equal(classify("success", "something_new"), "FAILED"));
test("분류: 성공 상태라도 작업이 취소되면 FAILED", () => assert.equal(classify("cancelled", "deployed"), "FAILED"));

test("운영 문서: 보류 변수, 되돌리기 순서, 수동 별칭 절차(스위치 꺼짐), 알려진 한계 두 항목", () => {
  const i = DOC.indexOf("## DEV Lambda 자동 배포");
  const sec = DOC.slice(i).split(/\n## /)[0];
  assert.match(sec, /DEV_LAMBDA_AUTO_DEPLOY_HOLD/);
  assert.match(sec, /해제만으로는 배포되지 않는다/);
  assert.match(sec, /보류 켜기|보류를 켠다/);
  assert.match(sec, /진행 중인 자동 배포 실행이 끝났는지/);
  assert.match(sec, /aws lambda get-alias --function-name <함수 이름> --name live/);
  assert.match(sec, /aws lambda update-alias --function-name <함수 이름> --name live --function-version <되돌릴 버전> --revision-id/);
  assert.match(sec, /취소될 수 있다/);
  assert.match(sec, /별칭이 옮겨지지 않았다고 단정하지 않는다/);
  assert.match(sec, /결과는 SKIPPED/);
  assert.match(sec, /push가 잦으면 배포가 밀린다/);
  assert.match(sec, /무관한 시험 실패도 배포를 멈춘다/);
});

test("공개 파일에 계정 번호·역할 ARN·비밀 이름·함수 이름을 적지 않는다", () => {
  const RB_TEXT = fs.readFileSync(path.join(ROOT, ROLLBACK_REL), "utf8");
  for (const [rel, t] of [[WF_REL, WF_TEXT], [ROLLBACK_REL, RB_TEXT], [DOC_REL, DOC]]) {
    assert.doesNotMatch(t, /\b\d{12}\b/, `${rel}: 12자리 계정 번호 형태 금지`);
    assert.doesNotMatch(t, /arn:aws/, `${rel}: ARN 금지`);
    assert.doesNotMatch(t, /dev-platform-(oauth|mcp)|ranikun-(platform|finance|carelog)-dev/, `${rel}: 함수 이름 금지`);
  }
});

test("운영 문서: DEV_AWS_ACCOUNT_ID는 저장소 변수, 옛 역할 변수·dev-lambda-devai-* 환경 안내 없음, 옛 실행 재실행 금지", () => {
  const RB_TEXT = fs.readFileSync(path.join(ROOT, ROLLBACK_REL), "utf8");
  assert.match(DOC, /저장소 변수\(repository\):[^\n]*DEV_AWS_ACCOUNT_ID/);
  assert.match(DOC, /DEV_LAMBDA_ARTIFACT_BUCKET/);
  assert.match(DOC, /AWS_REGION/);
  const oldRole = DOC.split("\n").filter((l) => l.includes("DEV_LAMBDA_RELEASER_ROLE_ARN") && !l.includes("넣지 않는다"));
  assert.equal(oldRole.length, 0, "문서에 옛 역할 변수 안내가 남아 있다");
  assert.ok(!DOC.includes("dev-lambda-devai-*"), "문서에 옛 dev-lambda-devai-* 환경 안내가 남아 있다");
  assert.ok(!RB_TEXT.includes("환경 승인"), "되돌리기 header에 옛 환경 승인 문구가 남아 있다");
  assert.match(DOC, /옛 실행[^\n]*다시 실행하지 않는다/);
});
