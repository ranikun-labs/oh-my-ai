#!/usr/bin/env node
// RPL-292: GitHub Actions 배포 workflow와 OIDC 역할 템플릿을 정적으로 검사한다. AWS·네트워크를 부르지 않는다.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WF = fs.readFileSync(path.join(ROOT, ".github/workflows/remote-harness-lambda-deploy.yml"), "utf8");
const CF = fs.readFileSync(path.join(ROOT, "server/deploy/github-oidc-deploy-role.yaml"), "utf8");

// 주석 줄을 뺀 본문 (주석 속 설명이 금지어 검사에 걸리지 않게 한다)
const strip = (t) => t.split("\n").filter((l) => !/^\s*#/.test(l)).map((l) => l.replace(/\s#\s.*$/, "")).join("\n");
const wf = strip(WF);
const cf = strip(CF);

// RPL-459: 소스 병합(push)만으로 운영 Lambda 배포가 실행되던 사고를 막는다.
// on 블록에 workflow_dispatch만 있어야 하고, push 트리거와 push 전제의 기본 action 폴백이 없어야 한다.
test("RPL-459: on은 workflow_dispatch만 있다(push 트리거 없음, 병합으로 배포되지 않는다)", () => {
  const onLines = [];
  let inOn = false;
  for (const l of WF.split("\n")) {
    if (/^on:\s*$/.test(l)) { inOn = true; continue; }
    if (inOn && /^\S/.test(l)) break;
    if (inOn && /^  [^\s#]/.test(l)) onLines.push(l.trim());
  }
  assert.deepEqual(onLines, ["workflow_dispatch:"]);
  assert.doesNotMatch(wf, /^\s*push:/m);
  assert.doesNotMatch(wf, /\|\|\s*'deploy'/, "push 전제의 기본 action 폴백('deploy')이 남아 있다");
  assert.match(wf, /PILOT_ACTION: \$\{\{ inputs\.action \}\}/);
});

test("workflow permissions는 id-token write와 contents read뿐이다", () => {
  const m = wf.match(/^permissions:\n((?:[ ]{2}\S.*\n)+)/m);
  assert.ok(m, "top-level permissions 필요");
  const lines = m[1].trim().split("\n").map((l) => l.trim()).sort();
  assert.deepEqual(lines, ["contents: read", "id-token: write"]);
  assert.equal((wf.match(/^[ ]+permissions:/gm) || []).length, 0, "job 수준 permissions 확장 금지");
});

test("environment lambda-pilot, concurrency, 저장소·브랜치 조건", () => {
  assert.match(wf, /^\s+environment: lambda-pilot$/m);
  assert.match(wf, /group: \$\{\{ \(github\.event_name == 'workflow_dispatch' && \(inputs\.action == 'stop' \|\| inputs\.action == 'resume'\)\) && 'remote-harness-lambda-control' \|\| 'remote-harness-lambda-pilot' \}\}\n\s+cancel-in-progress: false/);
  assert.match(wf, /if: github\.repository == 'ranikun-labs\/oh-my-ai' && github\.ref == 'refs\/heads\/master'/);
  assert.match(wf, /role-duration-seconds: 900/);
  assert.match(wf, /role-to-assume: \$\{\{ vars\.AWS_DEPLOY_ROLE_ARN \}\}/);
});

test("모든 uses는 40자리 SHA로 고정", () => {
  const uses = [...wf.matchAll(/^\s*(?:- )?uses:\s*(\S+)/gm)].map((m) => m[1]);
  assert.ok(uses.length >= 3);
  for (const u of uses) assert.match(u, /^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/, `SHA 고정 아님: ${u}`);
});

test("action 입력은 destroy·delete-url·fetch-token을 허용하지 않는다", () => {
  assert.doesNotMatch(wf, /destroy|delete-url|fetch-token/);
  assert.match(wf, /status\|deploy\|stop\|resume\) ;;/);
  // 입력을 run 스크립트에 직접 끼우지 않는다 (환경변수로만 전달)
  assert.doesNotMatch(wf, /run:[\s\S]{0,400}\$\{\{\s*(inputs|github\.event\.inputs)\./);
});

test("workflow의 secret은 OHMYAI_GITHUB_TOKEN 하나뿐이고 deploy 실행 단계 env에만 있다(출력·run 본문 삽입 없음)", () => {
  // 모든 secrets 토큰을 센다(형식이 달라도 빠지지 않도록). 참조 형식은 정확히 한 가지만 허용한다.
  const allSecrets = wf.match(/\bsecrets\b/g) ?? [];
  const refs = [...wf.matchAll(/\$\{\{\s*secrets\.([A-Za-z0-9_]+)\s*\}\}/g)];
  assert.equal(allSecrets.length, refs.length, "허용되지 않은 secrets 사용 형식이 있다");
  assert.equal(refs.length, 1, `secret 참조 수: ${refs.length} (정확히 1이어야 한다)`);
  assert.equal(refs[0][1], "OHMYAI_GITHUB_TOKEN", "허용되지 않은 secret 이름");
  // 참조는 "Run lambda-pilot.sh" 단계의 env 블록 안에만 있다. run 본문에는 없다.
  const start = wf.indexOf("- name: Run lambda-pilot.sh");
  assert.ok(start > 0, "Run lambda-pilot.sh 단계가 없다");
  const end = wf.indexOf("\n      - name:", start + 1);
  const step = wf.slice(start, end < 0 ? undefined : end);
  const runAt = step.indexOf("\n        run:");
  assert.ok(runAt > 0, "run 블록을 찾지 못했다");
  const envBlock = step.slice(0, runAt);
  assert.match(envBlock, /\n        env:\n          OHMYAI_GITHUB_TOKEN: \$\{\{ secrets\.OHMYAI_GITHUB_TOKEN \}\}$/);
  assert.equal(step.slice(runAt).includes("secrets"), false, "run 본문에 secret이 삽입됐다");
  assert.doesNotMatch(wf, /REMOTE_HARNESS_PILOT_TOKEN/);
});

test("workflow는 토큰을 출력하지 않는다", () => {
  assert.doesNotMatch(wf, /--budget-email/);
  assert.match(wf, /lambda-pilot\.sh "\$PILOT_ACTION"[\s\S]*--skip-role-write/);
  assert.match(wf, /::add-mask::\$host/);
  assert.doesNotMatch(wf, /url host:/);
  assert.doesNotMatch(wf, /\bset -x\b|\bxtrace\b/);
});

test("배포 후 검증: 401과 동시 실행 2", () => {
  assert.match(wf, /"\$code" = "401"/);
  assert.match(wf, /"\$conc" = "2"/);
  assert.match(wf, /exit 1/);
});

test("신뢰 정책: 정확한 environment subject와 StringEquals", () => {
  assert.match(cf, /StringEquals:\n\s+token\.actions\.githubusercontent\.com:aud: sts\.amazonaws\.com\n\s+token\.actions\.githubusercontent\.com:sub: !Ref GitHubOidcSubject\n/);
  const param = cf.match(/\n  GitHubOidcSubject:\n([\s\S]*?)\n  FunctionName:/);
  assert.ok(param, "GitHubOidcSubject 파라미터");
  assert.match(param[1], /Default: "repo:ranikun-labs@211108135\/oh-my-ai@1253020391:environment:lambda-pilot"\n/);
  const ap = param[1].match(/AllowedPattern: "([^"]+)"/);
  assert.ok(ap, "AllowedPattern");
  assert.equal(ap[1], "^repo:[^:*?]+:environment:lambda-pilot$");
  const re = new RegExp(ap[1]);
  assert.ok(!re.test("repo:ranikun-labs@1/oh-my-ai@2:environment:lambda-pilot*"));
  assert.ok(!re.test("repo:*:environment:lambda-pilot"));
  assert.ok(!re.test("repo:a?b:environment:lambda-pilot"));
  assert.ok(re.test("repo:ranikun-labs@211108135/oh-my-ai@1253020391:environment:lambda-pilot"));
  assert.doesNotMatch(cf, /StringLike/);
  assert.doesNotMatch(cf, /:sub:.*\*/);
  assert.match(cf, /ClientIdList:\n\s+- sts\.amazonaws\.com/);
  assert.equal((cf.match(/sts:AssumeRoleWithWebIdentity/g) || []).length, 1);
});

test("권한 정책: 와일드카드 Action 없음, 파괴적 Action 없음, * 리소스는 GetCallerIdentity뿐", () => {
  assert.doesNotMatch(cf, /Action:\s*["']?\*|-\s*["']?\*["']?\s*$/m);
  assert.doesNotMatch(cf, /(lambda|iam|logs|budgets|sts):\*/);
  assert.doesNotMatch(cf, /lambda:Delete|iam:Delete|logs:Delete|budgets:Delete|DeleteFunctionUrlConfig|RemovePermission|iam:Attach|iam:CreatePolicy|iam:UpdateAssumeRolePolicy/);
  const stmts = cf.split(/\n\s+- Sid: /).slice(1);
  assert.ok(stmts.length >= 6);
  for (const s of stmts) {
    const sid = s.split("\n")[0].trim();
    if (/Resource:\s*"\*"/.test(s)) {
      assert.equal(sid, "WhoAmI");
      assert.match(s, /Action: sts:GetCallerIdentity\n/);
    }
  }
  assert.match(cf, /iam:PassedToService: lambda\.amazonaws\.com/);
  const pass = stmts.find((s) => s.startsWith("PassExecRoleToLambdaOnly"));
  assert.match(pass, /Action: iam:PassRole/);
});

test("스크립트가 쓰는 Lambda·IAM API가 정책에 모두 있다", () => {
  for (const a of ["lambda:CreateFunction", "lambda:UpdateFunctionCode", "lambda:UpdateFunctionConfiguration",
    "lambda:PutFunctionConcurrency", "lambda:GetFunctionConcurrency", "lambda:GetFunctionConfiguration",
    "lambda:CreateFunctionUrlConfig", "lambda:GetFunctionUrlConfig", "lambda:AddPermission", "lambda:ListTags",
    "iam:GetRole", "iam:ListRoleTags", "iam:PassRole",
    "logs:CreateLogGroup", "logs:PutRetentionPolicy", "logs:DescribeLogGroups", "logs:ListTagsForResource",
    "budgets:ViewBudget", "sts:GetCallerIdentity"]) {
    assert.ok(cf.includes(a), `누락: ${a}`);
  }
});

// RPL-357: 배포 workflow의 run 본문은 OHMYAI_GITHUB_TOKEN 값을 로그로 내보내면 안 된다.
// 토큰은 step env로만 스크립트에 넘어간다. run 본문에서 참조하지 않는 것이 가장 단순한 보장이다.

// run 본문 추출: 블록 스칼라(`run: |`, `run: >-`, `run: |+` 등)와 한 줄 `run: <cmd>`(뒤따르는 더 들여쓴 이어 줄 포함)를 모두 본다.
// run 키보다 얕거나 같은 들여쓰기 줄이 나오면 그 step이 끝난 것이다. 다음 step의 env 블록을 본문으로 끌어오지 않는다.
function collectRunBodies(text) {
  const lines = text.split("\n");
  const bodies = [];
  for (let i = 0; i < lines.length; i++) {
    const m = /^(\s*)((?:-\s+)?)run:[ \t]*(.*?)\s*$/.exec(lines[i]);
    if (!m) continue;
    const keyCol = m[1].length + m[2].length;
    const value = m[3];
    const isBlock = value === "" || /^[|>][-+0-9]*(\s+#.*)?$/.test(value);
    const parts = isBlock ? [] : [value];
    for (let j = i + 1; j < lines.length; j++) {
      const l = lines[j];
      if (l.trim() !== "" && l.search(/\S/) <= keyCol) break;
      parts.push(l);
    }
    bodies.push(parts.filter((l) => !/^\s*#/.test(l)).join("\n"));
  }
  return bodies;
}

// run 본문 위반 검사. 줄 시작뿐 아니라 명령 구분자(; && || | 괄호) 뒤의 env·printenv도 잡는다.
// xtrace: set/bash/sh 옵션에 -x 계열(-x, -ex, -e -x 등)이나 xtrace가 있으면 명령을 추적 출력한다.
const RUN_CHECKS = [
  ["token", /OHMYAI_GITHUB_TOKEN/],
  ["env-dump", /(?:^|[;&|(`])\s*(?:env|printenv|export\s+-p|declare\s+-p)(?=[\s;&|)`]|$)/m],
  ["xtrace", /\b(?:set|bash|sh|zsh|ksh)\b[^\n;&|]*\s-[a-zA-Z]*x\b|xtrace/],
];
const violationsOf = (body) => RUN_CHECKS.filter(([, re]) => re.test(body)).map(([name]) => name);

test("run 본문은 OHMYAI_GITHUB_TOKEN 을 참조하거나 출력하지 않는다", () => {
  const runBodies = collectRunBodies(WF);
  assert.ok(runBodies.length >= 3, "run 본문을 찾지 못했다(파서 점검 필요)");
  for (const body of runBodies) {
    assert.deepEqual(violationsOf(body), [], `run 본문 위반 (${violationsOf(body).join(", ")}): ${body.trim().split("\n")[0]}`);
  }
});

// 파서와 검사기 자체의 자기 점검. 각 새 형식이 실제로 잡히는지, 정상 줄과 다음 step이 잘못 잡히지 않는지 확인한다.
const RUN_SELF_TESTS = [
  { name: "한 줄 run의 토큰 참조", want: ["token"], yaml: [
    "      - name: p",
    "        run: echo \"$OHMYAI_GITHUB_TOKEN\""] },
  { name: "folded run(>)의 둘째 줄 토큰 참조", want: ["token"], yaml: [
    "      - name: p",
    "        run: >",
    "          echo ok",
    "          echo \"$OHMYAI_GITHUB_TOKEN\""] },
  { name: "folded run(>-)의 env 덤프", want: ["env-dump"], yaml: [
    "      - name: p",
    "        run: >-",
    "          echo ok",
    "          env"] },
  { name: "run(|-)의 파이프 뒤 printenv", want: ["env-dump"], yaml: [
    "      - name: p",
    "        run: |-",
    "          echo x | printenv"] },
  { name: "한 줄 run의 세미콜론 뒤 env", want: ["env-dump"], yaml: [
    "      - name: p",
    "        run: echo x; env"] },
  { name: "한 줄 run의 && 뒤 env", want: ["env-dump"], yaml: [
    "      - name: p",
    "        run: true && env"] },
  { name: "한 줄 run의 || 뒤 printenv", want: ["env-dump"], yaml: [
    "      - name: p",
    "        run: false || printenv"] },
  { name: "한 줄 run 맨 앞 env 파이프", want: ["env-dump"], yaml: [
    "      - name: p",
    "        run: env | grep TOKEN"] },
  { name: "bash -x 추적", want: ["xtrace"], yaml: [
    "      - name: p",
    "        run: bash -x ./deploy.sh"] },
  { name: "sh -ex 추적", want: ["xtrace"], yaml: [
    "      - name: p",
    "        run: sh -ex ./deploy.sh"] },
  { name: "set -e -x 추적(블록)", want: ["xtrace"], yaml: [
    "      - name: p",
    "        run: |",
    "          set -e -x",
    "          ./deploy.sh"] },
  { name: "정상 줄은 잡히지 않음(set -euo, environment 문자열)", want: [], yaml: [
    "      - name: p",
    "        run: echo environment-ready; set -euo pipefail"] },
  { name: "다음 step의 env 블록은 본문에 섞이지 않음", want: [], yaml: [
    "      - name: p",
    "        run: echo hi",
    "        env:",
    "          OHMYAI_GITHUB_TOKEN: ${{ secrets.OHMYAI_GITHUB_TOKEN }}"] },
];

test("run 파서·검사기 자기 점검: 새 형식이 잡히고 정상 입력은 잡히지 않는다", () => {
  for (const s of RUN_SELF_TESTS) {
    const yaml = ["jobs:", "  j:", "    steps:", ...s.yaml].join("\n");
    const bodies = collectRunBodies(yaml);
    assert.equal(bodies.length, 1, `${s.name}: run 본문은 1개여야 한다 (실제 ${bodies.length})`);
    assert.deepEqual(violationsOf(bodies[0]), s.want, s.name);
  }
});

test("배포 역할에 IAM 쓰기 권한이 없고, 실행 역할은 템플릿이 만든다", () => {
  assert.doesNotMatch(cf, /iam:(CreateRole|TagRole|PutRolePolicy|Attach\w*|Put\w*Policy|Update\w*|Delete\w*|Create\w*|AddRoleToInstanceProfile)/);
  const iamActions = [...cf.matchAll(/^\s+- (iam:\w+)\s*$|Action: (iam:\w+)/gm)].map((m) => m[1] || m[2]).sort();
  assert.deepEqual(iamActions, ["iam:GetRole", "iam:ListRoleTags", "iam:PassRole"]);
  assert.match(cf, /ExecRole:\n\s+Type: AWS::IAM::Role/);
  assert.match(cf, /Service: lambda\.amazonaws\.com\n\s+Action: sts:AssumeRole/);
  assert.match(cf, /Key: Project\n\s+Value: remote-harness-pilot\n\s+- Key: ManagedBy\n\s+Value: script/);
});

test("CreateExecRole: 기존 실행 역할 재사용 옵션 (기본 true, ExecRole만 조건부)", () => {
  assert.match(cf, /CreateExecRole:\n\s+Type: String\n\s+Default: "true"\n\s+AllowedValues: \["true", "false"\]/);
  assert.match(cf, /CreateExec: !Equals \[!Ref CreateExecRole, "true"\]/);
  assert.match(cf, /ExecRole:\n\s+Type: AWS::IAM::Role\n\s+Condition: CreateExec\n/);
  // 배포 역할 정책은 두 모드에서 같아야 한다: ExecRole 리소스를 참조하지 않는다
  assert.doesNotMatch(cf, /GetAtt ExecRole|!Ref ExecRole|Fn::GetAtt:\s*\[?\s*ExecRole/);
  const deployPart = cf.slice(cf.indexOf("  DeployRole:"));
  assert.doesNotMatch(deployPart, /ExecRole\./);
  const arn = "arn:${AWS::Partition}:iam::${AWS::AccountId}:role/${FunctionName}-${Region}-exec";
  const stmts = cf.split(/\n\s+- Sid: /).slice(1);
  for (const sid of ["ExecRoleRead", "PassExecRoleToLambdaOnly"]) {
    const s = stmts.find((x) => x.startsWith(sid));
    assert.ok(s.split("\n").some((l) => l.trim() === `Resource: !Sub ${arn}`), `${sid}는 파라미터로 만든 ARN을 써야 한다`);
  }
  const iamActions = [...cf.matchAll(/^\s+- (iam:\w+)\s*$|Action: (iam:\w+)/gm)].map((m) => m[1] || m[2]).sort();
  assert.deepEqual(iamActions, ["iam:GetRole", "iam:ListRoleTags", "iam:PassRole"]);
});
