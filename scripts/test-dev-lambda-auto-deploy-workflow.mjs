#!/usr/bin/env node
// RPL-647: DEV Lambda 자동 배포 호출 workflow와 경로 필터를 정적으로 검사한다. AWS·네트워크를 부르지 않는다.
// 검사: 고정 SHA, push(dev) 트리거만, 작업별 권한, 스위치 꺼짐 때 건너뜀과 "배포 안 함" 표시, secrets 전달 없음,
// pull_request·fork에서 배포 없음, 빌드 한 번·같은 커밋, 공개 파일에 계정·역할 ARN·비밀 이름 없음.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WF_REL = ".github/workflows/dev-lambda-auto-deploy.yml";
const FILTER_REL = "scripts/deploy/dev-lambda-changed.sh";
const DOC_REL = "server/deploy/README.md";
const WF = fs.readFileSync(path.join(ROOT, WF_REL), "utf8");
const FILTER = fs.readFileSync(path.join(ROOT, FILTER_REL), "utf8");
const DOC = fs.readFileSync(path.join(ROOT, DOC_REL), "utf8");

const PINNED_REUSABLE = "ranikun-labs/platform-infra/.github/workflows/dev-lambda-release.yml@b96bfd2d94648c154b809541d82973e96e29a23d";
const SHA40 = /^[0-9a-f]{40}$/;

// 주석 줄을 뺀 본문 (주석 속 설명이 검사 문자열에 걸리지 않게 한다)
const strip = (t) => t.split("\n").filter((l) => !/^\s*#/.test(l)).join("\n");
const wf = strip(WF);

// job 블록을 이름별로 나눈다 (최상위 두 칸 들여쓰기 키 기준)
function jobs(text) {
  const start = text.indexOf("\njobs:\n");
  assert.ok(start >= 0, "jobs 블록 필요");
  const body = text.slice(start + "\njobs:\n".length).split("\n");
  const out = {};
  let cur = null;
  for (const line of body) {
    const m = /^ {2}([a-z][a-z0-9-]*):\s*$/.exec(line);
    if (m) { cur = m[1]; out[cur] = []; continue; }
    if (cur) out[cur].push(line);
  }
  return Object.fromEntries(Object.entries(out).map(([k, v]) => [k, v.join("\n")]));
}
const J = jobs(WF);
const JOB_NAMES = ["changes", "test", "build-oauth", "build-mcp", "release-oauth", "release-mcp", "summary"];

test("작업 목록이 정해진 구성이다", () => {
  assert.deepEqual(Object.keys(J).sort(), [...JOB_NAMES].sort());
});

test("트리거는 dev push 하나뿐이다 (PR·fork·수동 실행 경로 없음)", () => {
  const top = wf.split(/\n(?=[a-z])/).find((b) => b.startsWith("on:"));
  assert.ok(top, "on 블록 필요");
  const keys = [...top.matchAll(/^ {2}([a-z_]+):/gm)].map((m) => m[1]);
  assert.deepEqual(keys, ["push"]);
  assert.match(top, /branches:\n\s+- dev\n/);
  for (const bad of ["pull_request", "pull_request_target", "workflow_dispatch", "workflow_call", "schedule", "workflow_run"]) {
    assert.doesNotMatch(wf, new RegExp(`^\\s*${bad}:`, "m"), `${bad} 트리거 금지`);
  }
});

test("워크플로 기본 권한은 비어 있고, 작업별 권한은 최소다", () => {
  assert.match(wf, /^permissions: \{\}$/m);
  for (const name of JOB_NAMES) {
    const body = J[name];
    const perms = [...body.matchAll(/^ {6}([a-z-]+): (read|write|none)\s*$/gm)].map((m) => `${m[1]}:${m[2]}`);
    for (const p of perms) {
      assert.ok(!p.endsWith(":write") || p === "id-token:write", `${name}: 쓰기 권한 금지 (${p})`);
    }
    if (name === "release-oauth" || name === "release-mcp") {
      assert.deepEqual(perms.sort(), ["actions:read", "contents:read", "id-token:write"]);
    } else {
      assert.ok(!perms.includes("id-token:write"), `${name}: id-token 쓰기는 배포 호출 작업에만`);
    }
  }
});

test("secrets를 넘기지 않는다 (secrets: inherit 금지, 어떤 secrets 참조도 없음)", () => {
  assert.doesNotMatch(wf, /\bsecrets\s*:/);
  assert.doesNotMatch(wf, /secrets\./);
  assert.doesNotMatch(wf, /inherit/);
});

test("모든 uses는 40자리 SHA로 고정하고, 재사용 워크플로는 정본 커밋이다", () => {
  const uses = [...wf.matchAll(/^\s*(?:- )?uses:\s*(\S+)/gm)].map((m) => m[1]);
  assert.ok(uses.length >= 5, "uses가 충분히 있어야 한다");
  for (const u of uses) {
    assert.match(u, /^[\w.-]+\/[\w.-]+(\/[\w./-]+)?@[0-9a-f]{40}$/, `SHA 고정 아님: ${u}`);
  }
  const reusable = uses.filter((u) => u.includes("dev-lambda-release.yml"));
  assert.equal(reusable.length, 2, "재사용 워크플로 호출은 OAuth·MCP 두 곳");
  for (const u of reusable) assert.equal(u, PINNED_REUSABLE);
});

test("스위치 변수와 저장소·이벤트·브랜치 조건이 배포 작업마다 있다", () => {
  for (const name of ["changes", "release-oauth", "release-mcp"]) {
    const cond = J[name].match(/^ {4}if: (.*)$/m);
    assert.ok(cond, `${name}: if 필요`);
    assert.match(cond[1], /vars\.DEV_LAMBDA_RELEASE_ENABLED == 'true'/, `${name}: 스위치 조건`);
    assert.match(cond[1], /github\.repository == 'ranikun-labs\/oh-my-ai'/, `${name}: 저장소 조건`);
    assert.match(cond[1], /github\.event_name == 'push'/, `${name}: push 조건`);
    assert.match(cond[1], /github\.ref == 'refs\/heads\/dev'/, `${name}: dev 조건`);
  }
  // 스위치가 꺼지면 배포 호출이 아예 시작되지 않는다. 필수 전제 작업(시험·빌드)도 changes에 묶여 건너뛴다.
  assert.match(J.test, /needs: changes/);
  assert.match(J["build-oauth"], /needs: \[changes, test\]/);
  assert.match(J["build-mcp"], /needs: \[changes, test\]/);
});

test("스위치가 꺼지거나 건너뛰면 summary가 '배포 안 함'을 쓰고 배포 성공으로 보이지 않는다", () => {
  assert.match(J.summary, /always\(\)/);
  assert.match(J.summary, /SWITCH: \$\{\{ vars\.DEV_LAMBDA_RELEASE_ENABLED \}\}/);
  assert.match(J.summary, /배포 안 함 \(스위치 꺼짐, 배포 성공 아님\)/);
  assert.match(J.summary, /배포 안 함 \(이 함수 경로 변경 없음\)/);
  // 성공은 deployed 또는 already_deployed 뿐이다.
  assert.match(J.summary, /"\$state" == "deployed" \|\| "\$state" == "already_deployed"/);
  // 빈 상태·superseded는 배포 성공이 아니다. 빈 상태는 실패로 센다.
  assert.match(J.summary, /결과 상태가 비어 있거나 알 수 없음/);
  assert.match(J.summary, /exit "\$fail"/);
});

test("빌드는 한 번만 하고 같은 실행 아티팩트로 넘긴다 (호출 커밋 = 시험 커밋 = 빌드 커밋)", () => {
  for (const name of ["test", "build-oauth", "build-mcp"]) {
    assert.match(J[name], /ref: \$\{\{ github\.sha \}\}/, `${name}: 같은 커밋 checkout`);
  }
  assert.match(J["build-oauth"], /scripts\/deploy\/build-lambda-zip\.sh --product oauth --out "\$out\/devai-oauth\.zip" > "\$out\/manifest\.txt"/);
  assert.match(J["build-mcp"], /scripts\/deploy\/build-lambda-zip\.sh --product mcp --out "\$out\/devai-mcp\.zip" > "\$out\/manifest\.txt"/);
  for (const name of ["build-oauth", "build-mcp"]) {
    assert.doesNotMatch(J[name], /BUILD_PACKAGE_SKIP_NPM/, `${name}: 오프라인 빌드 금지`);
    assert.match(J[name], /actions\/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02 # v4\.6\.2/);
    assert.match(J[name], /if-no-files-found: error/);
  }
  assert.match(J.test, /node scripts\/test-lambda-zip-repro\.mjs/);
  assert.match(J.test, /node scripts\/test-dev-lambda-auto-deploy-workflow\.mjs/);
});

test("호출 입력: 제품 키, test_sha = 호출 커밋, 아티팩트 이름·해시, 보수적 형식 변경 표시", () => {
  const oauth = J["release-oauth"];
  const mcp = J["release-mcp"];
  assert.match(oauth, /product: devai-oauth/);
  assert.match(mcp, /product: devai-mcp/);
  for (const b of [oauth, mcp]) {
    assert.match(b, /mode: release/);
    assert.match(b, /test_sha: \$\{\{ github\.sha \}\}/);
    assert.match(b, /db_or_format_change: 'true'/);
    // 설정 차이 확인은 사람이 하는 표시라 호출자가 true로 켜지 않는다(기본 false 유지).
    assert.doesNotMatch(b, /release_confirm_config_diff: 'true'/);
    assert.doesNotMatch(b, /rollback/);
  }
  assert.match(oauth, /artifact_name: dev-lambda-devai-oauth/);
  assert.match(mcp, /artifact_name: dev-lambda-devai-mcp/);
  assert.match(oauth, /artifact_sha256: \$\{\{ needs\.build-oauth\.outputs\.package_sha256 \}\}/);
  assert.match(mcp, /artifact_sha256: \$\{\{ needs\.build-mcp\.outputs\.package_sha256 \}\}/);
  // DB 경로·SSM 이름은 저장소 변수로만 참조한다 (공개 파일에 값을 쓰지 않는다)
  assert.match(oauth, /migration_path_regex: \$\{\{ vars\.DEV_LAMBDA_DEVAI_OAUTH_DB_PATH_REGEX \}\}/);
  assert.match(mcp, /migration_path_regex: \$\{\{ vars\.DEV_LAMBDA_DEVAI_MCP_DB_PATH_REGEX \}\}/);
  assert.match(oauth, /db_applied_sha_ssm_parameter: \$\{\{ vars\.DEV_LAMBDA_DEVAI_OAUTH_DB_APPLIED_SHA_PARAMETER \}\}/);
  assert.match(mcp, /db_applied_sha_ssm_parameter: \$\{\{ vars\.DEV_LAMBDA_DEVAI_MCP_DB_APPLIED_SHA_PARAMETER \}\}/);
  for (const name of ["oauth", "mcp"]) {
    assert.match(J[`build-${name}`], new RegExp(`name: dev-lambda-devai-${name}\\n`));
  }
});

test("OAuth와 MCP는 서로 독립이다 (한쪽 작업이 다른 쪽 작업을 막지 않는다)", () => {
  assert.doesNotMatch(J["release-oauth"], /needs:.*release-mcp/);
  assert.doesNotMatch(J["release-mcp"], /needs:.*release-oauth/);
  assert.doesNotMatch(J["build-oauth"], /needs:.*build-mcp/);
  assert.doesNotMatch(J["build-mcp"], /needs:.*build-oauth/);
  assert.match(J["release-oauth"], /needs: build-oauth/);
  assert.match(J["release-mcp"], /needs: build-mcp/);
  // 결과는 summary가 함수별로 따로 쓴다.
  assert.match(J.summary, /report devai-oauth/);
  assert.match(J.summary, /report devai-mcp/);
});

test("동시 실행 취소 금지: 호출자에 취소형 concurrency가 없고, 재사용 워크플로 그룹과 이름이 겹치지 않는다", () => {
  assert.doesNotMatch(wf, /cancel-in-progress:\s*true/);
  assert.doesNotMatch(wf, /^concurrency:/m);
  assert.doesNotMatch(wf, /dev-lambda-release-/, "호출자가 재사용 워크플로와 같은 그룹을 쓰면 교착 위험");
});

test("전달 방식: run 스크립트 본문에 ${{ }} 식을 끼우지 않는다 (값은 env로만 전달)", () => {
  // run: | 블록의 본문(더 깊게 들여쓴 줄)만 모아 식이 없는지 본다.
  const lines = wf.split("\n");
  let blocks = 0;
  for (let i = 0; i < lines.length; i++) {
    const m = /^(\s*)(- )?run: \|\s*$/.exec(lines[i]);
    if (!m) continue;
    blocks++;
    const indent = m[1].length + (m[2] ? 2 : 0);
    for (let j = i + 1; j < lines.length; j++) {
      const l = lines[j];
      if (l.trim() !== "" && l.search(/\S/) <= indent) break;
      assert.doesNotMatch(l, /\$\{\{/, `run 본문에 식 금지: ${l.trim()}`);
    }
  }
  assert.equal(blocks, 4, "run: | 블록 수가 바뀌었다. 본문 검사 범위를 다시 확인한다");
});

test("호출자 워크플로 변경은 대상 함수 두 개 모두를 배포 대상으로 만든다", () => {
  const f = runFilter(".github/workflows/dev-lambda-auto-deploy.yml\n");
  assert.deepEqual(f, { oauth: "true", mcp: "true" });
});

// 경로 필터 시험 (stdin으로 바뀐 파일 목록을 준다)
function runFilter(input) {
  const r = spawnSync("bash", [path.join(ROOT, FILTER_REL)], { input, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  return Object.fromEntries(r.stdout.trim().split("\n").map((l) => l.split("=")));
}

test("경로 필터: 관련 경로만 해당 함수를 배포 대상으로 만든다", () => {
  assert.deepEqual(runFilter("README.md\ndocs/x.md\n"), { oauth: "false", mcp: "false" });
  assert.deepEqual(runFilter(""), { oauth: "false", mcp: "false" });
  assert.deepEqual(runFilter("server/oauth/assemble.mjs\n"), { oauth: "true", mcp: "true" });
  assert.deepEqual(runFilter("server/src/request-guard.mjs\n"), { oauth: "true", mcp: "true" });
  assert.deepEqual(runFilter("server/src/lambda.mjs\n"), { oauth: "false", mcp: "true" });
  assert.deepEqual(runFilter("server/document-hub/app.mjs\n"), { oauth: "false", mcp: "true" });
  assert.deepEqual(runFilter("scripts/lib/knowledge-core.mjs\n"), { oauth: "false", mcp: "true" });
  assert.deepEqual(runFilter("scripts/deploy/build-lambda-zip.sh\n"), { oauth: "true", mcp: "true" });
  assert.deepEqual(runFilter("server/package-lock.json\n"), { oauth: "true", mcp: "true" });
});

test("경로 필터와 workflow 파일이 같은 호출자 이름을 쓴다", () => {
  assert.match(FILTER, new RegExp(`CALLER_WF="${WF_REL.replace(/[.]/g, "\\.")}"`));
});

test("공개 파일에 계정 번호·역할 ARN·비밀 이름·함수 이름을 적지 않는다", () => {
  const texts = { [WF_REL]: WF, [FILTER_REL]: FILTER, [DOC_REL]: DOC };
  const section = DOC.slice(DOC.indexOf("## DEV Lambda 자동 배포"));
  for (const [rel, t] of Object.entries(texts)) {
    assert.doesNotMatch(t, /\b\d{12}\b/, `${rel}: 12자리 계정 번호 형태 금지`);
    assert.doesNotMatch(t, /arn:aws/, `${rel}: ARN 금지`);
    assert.doesNotMatch(t, /dev-platform-(oauth|mcp)|ranikun-(platform|finance|carelog)-dev/, `${rel}: 함수 이름 금지`);
  }
  assert.doesNotMatch(section, /\b\d{12}\b|arn:aws|secrets\./);
});

test("운영 문서 절: 켜는 조건, 순서, 되돌리기, 확인 방법이 있다", () => {
  const i = DOC.indexOf("## DEV Lambda 자동 배포");
  assert.ok(i >= 0, "운영 문서에 'DEV Lambda 자동 배포' 절 필요");
  const sec = DOC.slice(i).split(/\n## /)[0];
  for (const key of ["켜는 조건", "켜는 순서", "되돌리기", "확인"]) {
    assert.ok(sec.includes(key), `절에 '${key}' 필요`);
  }
  assert.match(sec, /DEV_LAMBDA_RELEASE_ENABLED/);
  assert.match(sec, /별칭/);
  assert.match(sec, /b96bfd2d/);
});
