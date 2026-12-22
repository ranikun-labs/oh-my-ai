#!/usr/bin/env node
// RPL-264: dev/main 전환 사전 정합화 테스트. dev 는 기본 통합 브랜치, main 은 승격 브랜치, master 는 호환 경로다.
// 네트워크·실제 원격·실제 정책 파일에 닿지 않는다(push 판정은 주입, 워크플로는 텍스트로 확인).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { evaluatePushGuard, PROTECTED_BRANCHES } from "./lib/push-guard.mjs";
import { DEPENDENCY_MISSING_EXIT_CODE, missingYamlDependency } from "./lib/yaml-dependency.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const missingYaml = missingYamlDependency(root);
if (missingYaml) {
  console.error(missingYaml);
  process.exit(DEPENDENCY_MISSING_EXIT_CODE);
}
const YAML = createRequire(path.join(root, ".github/ci/yaml/package.json"))("yaml");
const ev = (command) => ({ tool_name: "Bash", cwd: here, tool_input: { command } });
const feature = { resolveBranch: () => "feat/RPL-264-x" };
const decision = (command) => evaluatePushGuard(ev(command), feature)?.hookSpecificOutput?.permissionDecision ?? "allow";

let n = 0;
const t = (name, fn) => { fn(); n++; console.log(`ok - ${name}`); };

t("push-guard: dev 직접 push 는 차단한다(RPL-264 FAIL→PASS: 이전에는 허용)", () => {
  assert.equal(PROTECTED_BRANCHES.has("dev"), true);
  assert.equal(decision("git push origin HEAD:dev"), "deny");
  assert.equal(decision("git push origin HEAD:refs/heads/dev"), "deny");
});

t("push-guard: main·master 는 기존대로 차단하고 feature 는 허용한다(회귀 가드)", () => {
  assert.equal(decision("git push origin HEAD:main"), "deny");
  assert.equal(decision("git push origin HEAD:master"), "deny");
  assert.equal(decision("git push -u origin HEAD:claude/affectionate-darwin-cmqwsu-rpl264-devmain"), "allow");
});

t("워크플로: baseline 테스트 워크플로 push 트리거에 dev·main 이 추가되고 master 는 유지된다", () => {
  const text = readFileSync(path.join(root, ".github/workflows/baseline-all-tests.yml"), "utf8");
  const push = text.slice(text.indexOf("  push:"));
  assert.match(push, /- master\n\s+- dev\n\s+- main/);
});

// RPL-612: concurrency 식을 이벤트별로 계산한다. 이 워크플로가 쓰는 문법(||, &&, ==, !=, 문자열, format, github.*)만
// 지원하고, 모르는 문법은 통과시키지 않고 던진다(식을 바꾸면 시험도 함께 확인하게 한다).
function evalExpression(source, github) {
  const tokens = source.match(/'(?:[^']|'')*'|\|\||&&|==|!=|[(),]|[A-Za-z_][\w.-]*|\S/g) ?? [];
  let i = 0;
  const eat = (token) => { assert.equal(tokens[i], token, `지원하지 않는 식: ${source}`); i++; };
  const primary = () => {
    const token = tokens[i++];
    if (token === "(") { const value = or(); eat(")"); return value; }
    if (token?.startsWith("'")) return token.slice(1, -1).replaceAll("''", "'");
    if (token === "true" || token === "false") return token === "true";
    if (token === "format") {
      eat("(");
      const args = [or()];
      while (tokens[i] === ",") { i++; args.push(or()); }
      eat(")");
      return args[0].replace(/\{(\d+)\}/g, (_, k) => String(args[Number(k) + 1]));
    }
    assert.match(token ?? "", /^github\./, `지원하지 않는 식: ${source}`);
    return token.split(".").slice(1).reduce((value, key) => value?.[key], github) ?? "";
  };
  const equality = () => {
    let left = primary();
    while (tokens[i] === "==" || tokens[i] === "!=") {
      const wantSame = tokens[i++] === "==";
      left = (left === primary()) === wantSame;
    }
    return left;
  };
  const and = () => {
    let left = equality();
    while (tokens[i] === "&&") { i++; const right = equality(); left = left && right; }
    return left;
  };
  const or = () => {
    let left = and();
    while (tokens[i] === "||") { i++; const right = and(); left = left || right; }
    return left;
  };
  const value = or();
  assert.equal(i, tokens.length, `지원하지 않는 식: ${source}`);
  return value;
}
const evalField = (field, github) => {
  if (typeof field !== "string") return field;
  const parts = [...field.matchAll(/\$\{\{(.*?)\}\}/g)];
  if (parts.length === 1 && parts[0][0] === field) return evalExpression(parts[0][1], github);
  return field.replace(/\$\{\{(.*?)\}\}/g, (_, source) => String(evalExpression(source, github)));
};
const baseline = YAML.parse(readFileSync(path.join(root, ".github/workflows/baseline-all-tests.yml"), "utf8"));
const concurrencyOf = (github) => ({
  group: evalField(baseline.concurrency.group, github),
  cancel: evalField(baseline.concurrency["cancel-in-progress"] ?? false, github),
});
const pr = (number, sha) => concurrencyOf({
  event_name: "pull_request", ref: `refs/pull/${number}/merge`, sha, event: { pull_request: { number } },
});
const push = (branch, sha, run = 1) => concurrencyOf({
  event_name: "push", ref: `refs/heads/${branch}`, sha, run_id: run, run_number: run, run_attempt: run, event: {},
});

t("워크플로: 같은 PR 의 새 커밋은 앞 실행을 취소하고 다른 PR 은 건드리지 않는다(RPL-612)", () => {
  assert.equal(pr(7, "a1").group, pr(7, "b2").group);
  assert.equal(pr(7, "b2").cancel, true);
  assert.notEqual(pr(7, "a1").group, pr(8, "a1").group);
});

t("워크플로: 통합 브랜치 push 는 커밋마다 따로 끝까지 돈다(RPL-612 FAIL→PASS: 이전에는 다음 병합이 취소)", () => {
  for (const branch of ["dev", "master", "main"]) {
    assert.notEqual(push(branch, "a1").group, push(branch, "b2").group, `${branch}: 다른 커밋은 다른 그룹`);
    assert.equal(push(branch, "b2").cancel, false, `${branch}: 실행 중인 시험을 취소하지 않는다`);
    // run_id 처럼 실행마다 바뀌는 값이 아니라 커밋으로 묶어, 같은 커밋이 겹쳐 돌지 않게 한다.
    assert.equal(push(branch, "a1", 100).group, push(branch, "a1", 200).group, `${branch}: 같은 커밋은 같은 그룹`);
  }
  assert.notEqual(push("dev", "a1").group, push("main", "a1").group);
  assert.notEqual(push("dev", "a1").group, pr(7, "a1").group);
});

t("워크플로: job 단위 concurrency 로 취소를 다시 켜지 않는다(RPL-612)", () => {
  for (const [name, job] of Object.entries(baseline.jobs)) assert.equal(job.concurrency, undefined, name);
});

t("워크플로: 운영 배포 워크플로는 트리거를 바꾸지 않는다(수정 금지, dispatch 전용 유지)", () => {
  const text = readFileSync(path.join(root, ".github/workflows/remote-harness-lambda-deploy.yml"), "utf8");
  assert.equal(/^\s*(push|pull_request):/m.test(text), false);
  assert.match(text, /workflow_dispatch:/);
});

console.log(`devmain-branch-policy: ${n} checks passed`);
