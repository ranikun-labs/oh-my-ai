#!/usr/bin/env node
// RPL-459: Lambda 패키지 digest 계약 검사.
// - 정적: lambda-package-digest.yml 은 배포 권한·environment·secrets 없이 같은 커밋을 두 번 빌드해 비교한다.
// - 동적: scripts/deploy/build-package.sh 를 오프라인(BUILD_PACKAGE_SKIP_NPM=1)으로 두 번 실행해 digest가 같은지 본다.
//   npm ci를 건너뛰므로 운영 의존성은 빠진다. 재현성(같은 입력 → 같은 zip)만 검사한다. AWS·네트워크를 부르지 않는다.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WF_PATH = path.join(ROOT, ".github/workflows/lambda-package-digest.yml");
const BUILD_PATH = path.join(ROOT, "scripts/deploy/build-package.sh");
const WF = fs.readFileSync(WF_PATH, "utf8");
const BUILD = fs.readFileSync(BUILD_PATH, "utf8");

// 주석 줄을 뺀 본문 (주석 속 설명이 금지어 검사에 걸리지 않게 한다)
const wf = WF.split("\n").filter((l) => !/^\s*#/.test(l)).join("\n");

test("워크플로 permissions는 contents: read 하나뿐이다", () => {
  const m = wf.match(/^permissions:\n((?:[ ]{2}\S.*\n)+)/m);
  assert.ok(m, "top-level permissions 필요");
  assert.deepEqual(m[1].trim().split("\n").map((l) => l.trim()), ["contents: read"]);
  assert.equal((wf.match(/^\s+permissions:/gm) || []).length, 1, "job 수준 permissions 확장 금지");
});

test("environment·id-token·secrets·AWS 참조가 없다", () => {
  assert.doesNotMatch(wf, /^\s*environment:/m);
  assert.doesNotMatch(wf, /id-token/);
  assert.doesNotMatch(wf, /\bsecrets\b/);
  assert.doesNotMatch(wf, /\baws\b|configure-aws-credentials|AWS_/);
});

test("트리거는 pull_request이고 경로 필터가 계약대로다", () => {
  assert.match(wf, /^on:\n\s+pull_request:\n\s+paths:\n/m);
  assert.doesNotMatch(wf, /^\s+push:/m);
  assert.doesNotMatch(wf, /workflow_dispatch/);
  for (const p of ["server/**", "contracts/**", "scripts/lib/**", "scripts/deploy/**", ".github/workflows/lambda-package-digest.yml"]) {
    assert.ok(wf.includes(`- "${p}"`), `paths 누락: ${p}`);
  }
});

test("checkout은 PR HEAD SHA를 명시한다 (summary head가 병합 가상 커밋이 되지 않게)", () => {
  assert.match(wf, /ref: \$\{\{ github\.event\.pull_request\.head\.sha \}\}/);
  // 식은 with 입력에만 두고 run 본문에 직접 넣지 않는다.
  const runBodies = wf.split(/^\s+run: \|\n/m).slice(1).join("\n");
  assert.doesNotMatch(runBodies, /\$\{\{/);
});

test("모든 uses는 40자리 SHA로 고정", () => {
  const uses = [...wf.matchAll(/^\s*(?:- )?uses:\s*(\S+)/gm)].map((m) => m[1]);
  assert.ok(uses.length >= 2);
  for (const u of uses) assert.match(u, /^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/, `SHA 고정 아님: ${u}`);
});

test("같은 커밋을 두 번 빌드하고 sha256을 비교하며 summary에 digest를 남긴다", () => {
  const builds = [...wf.matchAll(/build-package\.sh\b/g)];
  assert.equal(builds.length, 2, "build-package.sh 호출은 정확히 2번이어야 한다");
  assert.match(wf, /d1" = "\$d2"/);
  assert.match(wf, /GITHUB_STEP_SUMMARY/);
  assert.match(wf, /sha256 \(build 1\)/);
  assert.match(wf, /exit 1/);
  // 두 빌드의 HEAD가 같아야 한다는 조건
  assert.match(wf, /h1" != "\$h2"/);
});

test("build-package.sh는 AWS·secret·set -x를 쓰지 않는다", () => {
  const body = BUILD.split("\n").filter((l) => !/^\s*#/.test(l)).join("\n");
  assert.doesNotMatch(body, /\baws\s/);
  // 실행 점검의 REMOTE_HARNESS_PILOT_TOKEN 키는 임시 생성 값(randomBytes)만 받는다. 실제 secret 참조만 막는다.
  assert.doesNotMatch(body, /secrets\.|OHMYAI_GITHUB_TOKEN/);
  assert.match(body, /randomBytes/);
  assert.doesNotMatch(body, /\bset -x\b/);
  assert.doesNotMatch(body, /--no-verify/);
});

test("build-package.sh의 입력 목록은 lambda-pilot.sh와 같다", () => {
  const pilot = fs.readFileSync(path.join(ROOT, "server/deploy/lambda-pilot.sh"), "utf8");
  const grab = (src) => {
    const m = src.match(/PACKAGE_PATHS=\(([\s\S]*?)\)\n/);
    assert.ok(m, "PACKAGE_PATHS 정의를 찾지 못했다");
    return m[1].replace(/\\\n/g, " ").trim().split(/\s+/).sort();
  };
  assert.deepEqual(grab(BUILD), grab(pilot));
  const zipPilot = pilot.match(/zip -qr -X "\$PKG_ZIP" ([^\n)]+)/);
  assert.ok(zipPilot, "lambda-pilot.sh zip 구성을 찾지 못했다");
  assert.equal(zipPilot[1].trim(), "server scripts contracts config skills capabilities");
});

// 동적 검사: 오프라인으로 두 번 빌드해 같은 digest가 나오는지 본다.
const runBuild = (out, env = {}) => spawnSync("bash", [BUILD_PATH, "--out", out], {
  cwd: ROOT, encoding: "utf8", env: { ...process.env, ...env, BUILD_PACKAGE_SKIP_NPM: "1" },
});
const field = (stdout, key) => (stdout.match(new RegExp(`^${key}=(.*)$`, "m")) || [])[1];
const hasUnzip = spawnSync("unzip", ["-v"]).status === 0;

test("오프라인 두 번 빌드: 같은 HEAD에서 sha256과 zip 바이트가 같다", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lambda-package-digest-"));
  try {
    const a = runBuild(path.join(dir, "a", "p.zip"));
    assert.equal(a.status, 0, a.stderr);
    // 시간이 흐른 뒤 빌드해도 같아야 하므로 1초 이상 간격을 둔다.
    spawnSync("sleep", ["1.1"]);
    const b = runBuild(path.join(dir, "b", "p.zip"));
    assert.equal(b.status, 0, b.stderr);
    const da = field(a.stdout, "package_sha256");
    const db = field(b.stdout, "package_sha256");
    assert.match(da ?? "", /^[0-9a-f]{64}$/);
    assert.equal(da, db, "같은 커밋에서 digest가 달라졌다 (재현성 실패)");
    assert.equal(field(a.stdout, "head_sha"), field(b.stdout, "head_sha"));
    assert.equal(field(a.stdout, "package_deps"), "skipped");
    assert.ok(fs.readFileSync(path.join(dir, "a", "p.zip")).equals(fs.readFileSync(path.join(dir, "b", "p.zip"))), "zip 바이트가 다르다");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("zip 내용: 실행 패키지만 담고 배포·CI 파일은 담지 않는다", { skip: !hasUnzip && "unzip 없음 (NOT_RUN)" }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lambda-package-list-"));
  try {
    const out = path.join(dir, "p.zip");
    const r = runBuild(out);
    assert.equal(r.status, 0, r.stderr);
    const list = spawnSync("unzip", ["-Z1", out], { encoding: "utf8" }).stdout.trim().split("\n");
    assert.ok(list.includes("server/src/lambda.mjs"), "핸들러 누락");
    assert.ok(list.includes("server/package-lock.json"), "lockfile 누락");
    assert.ok(list.includes("contracts/knowledge-resolve.schema.json"), "계약 파일 누락");
    assert.ok(list.includes("config/knowledge-repos.json"), "설정 파일 누락");
    assert.ok(!list.some((f) => f.startsWith("server/deploy/") || f.startsWith(".github/") || f.startsWith("docs/")), "배포·CI·문서 파일이 포함됐다");
    assert.equal(new Set(list).size, list.length, "zip 항목이 중복됐다");
    assert.deepEqual(list, [...list].sort(), "zip 항목 순서가 정렬되지 않았다");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// RPL-459 재발 방지 (MAJOR-1): 이 PR이 추가한 파일이 배포 workflow의 push 트리거 경로에 걸리면
// 병합 즉시 운영 Lambda 배포가 실행된다. 배포 workflow의 paths를 실제로 파싱해 비교한다(하드코딩 금지).
const DEPLOY_WF_PATH = path.join(ROOT, ".github/workflows/remote-harness-lambda-deploy.yml");
const PR_ADDED_FILES = [
  ".github/workflows/lambda-package-digest.yml",
  "scripts/deploy/build-package.sh",
  "scripts/test-lambda-package-digest.mjs",
  "docs/contracts/deploy-approval-contract.md",
];

// RPL-459: 배포 workflow의 push 트리거는 제거됐다. 트리거가 있으면 그 paths를 읽고, 없으면 빈 목록으로 본다.
const hasDeployPushTrigger = (text) => /^  push:\s*$/m.test(text);

// on.push.paths 목록을 줄 단위로 읽는다. 배포 workflow의 구조(on: / push: / paths: / - "...")만 따른다.
function deployPushPaths(text) {
  const lines = text.split("\n");
  const onAt = lines.findIndex((l) => /^on:\s*$/.test(l));
  assert.ok(onAt >= 0, "on: 블록이 없다");
  const pushAt = lines.findIndex((l, i) => i > onAt && /^  push:\s*$/.test(l));
  assert.ok(pushAt > onAt, "on.push 블록이 없다");
  const pathsAt = lines.findIndex((l, i) => i > pushAt && /^    paths:\s*$/.test(l));
  assert.ok(pathsAt > pushAt, "on.push.paths 블록이 없다");
  const out = [];
  for (let i = pathsAt + 1; i < lines.length; i++) {
    const m = /^      - "([^"]+)"\s*$/.exec(lines[i]);
    if (!m) break;
    out.push(m[1]);
  }
  assert.ok(out.length > 0, "on.push.paths 항목을 읽지 못했다");
  return out;
}
// GitHub paths 글롭: ** 는 / 포함 임의 문자열, * 는 / 를 뺀 임의 문자열.
const globToRe = (g) => new RegExp("^" + g.split("**").map((part) =>
  part.split("*").map((x) => x.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join("[^/]*")).join(".*") + "$");

test("회귀: 이 PR이 추가한 파일은 배포 workflow의 push paths에 걸리지 않는다 (push 트리거가 없으면 걸릴 수 없다)", () => {
  const deployText = fs.readFileSync(DEPLOY_WF_PATH, "utf8");
  const patterns = hasDeployPushTrigger(deployText) ? deployPushPaths(deployText) : [];
  for (const f of PR_ADDED_FILES) {
    assert.ok(fs.existsSync(path.join(ROOT, f)), `파일 없음: ${f}`);
    const hit = patterns.filter((p) => globToRe(p).test(f));
    assert.deepEqual(hit, [], `${f} 이(가) 배포 push 트리거에 걸린다: ${hit.join(", ")}`);
  }
});

test("회귀 자기 점검: 글롭 변환은 server/**가 scripts/deploy 를 잡지 않고 실제 경로는 잡는다", () => {
  assert.ok(globToRe("server/**").test("server/src/lambda.mjs"));
  assert.ok(!globToRe("server/**").test("scripts/deploy/build-package.sh"));
  assert.ok(!globToRe("scripts/lib/**").test("scripts/deploy/build-package.sh"));
  assert.ok(globToRe("scripts/lib/**").test("scripts/lib/x.mjs"));
  assert.ok(!globToRe("scripts/lib/**").test("scripts/lib2/x.mjs"));
});
