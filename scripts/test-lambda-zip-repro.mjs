#!/usr/bin/env node
// RPL-459: Lambda ZIP 빌더(scripts/deploy/build-lambda-zip.sh) 재현성·계약 시험. AWS·토큰을 쓰지 않는다.
// - 정적: OAuth 파일 목록·설치 옵션·진입점이 server/deploy/oauth-lambda-deploy.sh 와 같은지 대조한다(어긋나면 실패).
// - 오프라인(기본): 커밋 HEAD를 서로 다른 두 위치에 복제해 umask·시간대를 바꿔 두 번 만들고 sha256을 비교한다.
//   npm ci 를 건너뛰므로(BUILD_PACKAGE_SKIP_NPM=1) 운영 의존성은 빠진다. 거부 조건도 여기서 본다.
// - 네트워크(LAMBDA_ZIP_REPRO_NET=1): 실제 npm ci 로 두 제품을 만들어 같은 해시, 개발 의존성 부재, 진입점 불러오기를 본다.
//   이 값이 없으면 해당 시험은 NOT_RUN(건너뜀)으로 남는다.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BUILDER_REL = "scripts/deploy/build-lambda-zip.sh";
const DEPLOY_REL = "server/deploy/oauth-lambda-deploy.sh";
const BUILDER_TEXT = fs.readFileSync(path.join(ROOT, BUILDER_REL), "utf8");
const DEPLOY_TEXT = fs.readFileSync(path.join(ROOT, DEPLOY_REL), "utf8");
const NET = process.env.LAMBDA_ZIP_REPRO_NET === "1";
const HAS_UNZIP = spawnSync("unzip", ["-v"]).status === 0;

const bashArray = (text, name) => {
  const m = new RegExp(`^${name}=\\(([\\s\\S]*?)\\)`, "m").exec(text);
  assert.ok(m, `${name} 배열을 찾지 못했다`);
  return m[1].replace(/\\\n/g, " ").split(/\s+/).filter(Boolean);
};
const bashScalar = (text, name) => {
  const m = new RegExp(`^${name}="([^"]*)"`, "m").exec(text);
  assert.ok(m, `${name} 값을 찾지 못했다`);
  return m[1];
};
// 주석 줄을 뺀 본문 (주석 속 설명이 금지어 검사에 걸리지 않게 한다)
const builderBody = BUILDER_TEXT.split("\n").filter((l) => !/^\s*#/.test(l)).join("\n");

// 두 목록의 차이. 빈 결과가 "같다"는 뜻이다.
export function listDiff(a, b) {
  const sa = new Set(a);
  const sb = new Set(b);
  return { onlyA: [...sa].filter((x) => !sb.has(x)), onlyB: [...sb].filter((x) => !sa.has(x)) };
}

const git = (args, cwd) => {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(r.status, 0, `git ${args.join(" ")} 실패: ${r.stderr}`);
  return r.stdout.trim();
};

// HEAD 커밋을 새 위치에 복제한다. 작업 트리의 미커밋 변경은 가져가지 않는다.
function cloneHead(dir) {
  const head = git(["rev-parse", "HEAD"], ROOT);
  spawnSync("git", ["clone", "--quiet", "--no-hardlinks", ROOT, dir], { encoding: "utf8" });
  git(["checkout", "--quiet", "--detach", head], dir);
  return head;
}

// 빌더를 umask·시간대를 바꿔 실행한다. 인자는 bash 인자로 넘겨 셸 해석을 피한다.
function runBuilder(repoDir, product, out, { umask = "022", tz = "UTC", env = {} } = {}) {
  return spawnSync(
    "bash",
    ["-c", 'umask "$1"; shift; exec bash "$@"', "bash", umask, path.join(repoDir, BUILDER_REL), "--product", product, "--out", out],
    { cwd: repoDir, encoding: "utf8", env: { ...process.env, TZ: tz, ...env } },
  );
}
const field = (stdout, key) => (stdout.match(new RegExp(`^${key}=(.*)$`, "m")) || [])[1];

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "lambda-zip-repro-"));

// ---------- 정적 대조 ----------

test("OAuth 파일 목록이 배포 스크립트 PACKAGE_PATHS와 같다", () => {
  const d = listDiff(bashArray(BUILDER_TEXT, "OAUTH_PACKAGE_PATHS"), bashArray(DEPLOY_TEXT, "PACKAGE_PATHS"));
  assert.deepEqual(d, { onlyA: [], onlyB: [] }, "빌더와 배포 스크립트의 OAuth 파일 목록이 어긋났다");
});

test("대조 시험 자체가 어긋남을 잡는다 (목록에 한 항목을 더하면 실패로 판정)", () => {
  const deployList = bashArray(DEPLOY_TEXT, "PACKAGE_PATHS");
  const d = listDiff([...deployList, "server/extra-fake.mjs"], deployList);
  assert.deepEqual(d.onlyA, ["server/extra-fake.mjs"]);
  assert.notDeepEqual(d, { onlyA: [], onlyB: [] });
});

test("진입점이 배포 스크립트 HANDLER와 같은 파일이다", () => {
  const handler = bashScalar(DEPLOY_TEXT, "HANDLER");
  const file = handler.replace(/\.[^./]+$/, ".mjs");
  assert.equal(bashScalar(BUILDER_TEXT, "OAUTH_ENTRY_FILE"), file);
});

test("의존성 설치 옵션이 배포 스크립트와 같다", () => {
  const cmd = "npm ci --omit=dev --ignore-scripts";
  assert.ok(DEPLOY_TEXT.includes(cmd), "배포 스크립트의 npm ci 옵션을 찾지 못했다");
  assert.ok(builderBody.includes(cmd), "빌더의 npm ci 옵션이 다르다");
});

test("MCP는 기존 build-package.sh를 그대로 부른다", () => {
  assert.match(builderBody, /bash "\$SCRIPT_DIR\/build-package\.sh" --out "\$OUT"/);
});

test("빌더는 AWS·비밀·추적 옵션을 쓰지 않는다", () => {
  assert.doesNotMatch(builderBody, /\baws\s/);
  assert.doesNotMatch(builderBody, /secrets\.|OHMYAI_GITHUB_TOKEN/);
  assert.doesNotMatch(builderBody, /\bset -x\b/);
  assert.doesNotMatch(builderBody, /--no-verify/);
  assert.doesNotMatch(builderBody, /update-function|create-function|publish-version/);
});

// ---------- 오프라인 시험 (npm 없음) ----------

test("제품 인자는 mcp·oauth만 받고 나머지는 거부하며 파일을 만들지 않는다", () => {
  const dir = tmp();
  try {
    for (const bad of ["MCP", "oauth2", "", "all"]) {
      const out = path.join(dir, `bad-${bad || "empty"}.zip`);
      const args = bad === "" ? ["--out", out] : ["--product", bad, "--out", out];
      const r = spawnSync("bash", [path.join(ROOT, BUILDER_REL), ...args], { encoding: "utf8", env: { ...process.env, BUILD_PACKAGE_SKIP_NPM: "1" } });
      assert.notEqual(r.status, 0, `product=${JSON.stringify(bad)} 이 거부되지 않았다`);
      assert.equal(fs.existsSync(out), false, "거부된 실행이 zip을 만들었다");
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("--out 생략과 알 수 없는 옵션은 거부한다", () => {
  for (const args of [["--product", "mcp"], ["--product", "mcp", "--out", "x.zip", "--extra"]]) {
    const r = spawnSync("bash", [path.join(ROOT, BUILDER_REL), ...args], { encoding: "utf8", env: { ...process.env, BUILD_PACKAGE_SKIP_NPM: "1" } });
    assert.notEqual(r.status, 0, `거부되지 않았다: ${args.join(" ")}`);
  }
});

test("기존 --out 파일을 덮어쓰지 않는다 (내용 보존)", () => {
  const dir = tmp();
  try {
    const out = path.join(dir, "keep.zip");
    fs.writeFileSync(out, "KEEP-ME");
    for (const product of ["mcp", "oauth"]) {
      const r = runBuilder(ROOT, product, out, { env: { BUILD_PACKAGE_SKIP_NPM: "1" } });
      assert.notEqual(r.status, 0, `${product}가 기존 파일을 덮어썼다`);
      assert.equal(fs.readFileSync(out, "utf8"), "KEEP-ME");
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("패키지 입력에 수정된 추적 파일이나 추적 안 된 파일이 있으면 두 제품 모두 중단한다", () => {
  const dir = tmp();
  try {
    const clone = path.join(dir, "dirty-clone");
    cloneHead(clone);
    const env = { BUILD_PACKAGE_SKIP_NPM: "1" };
    // 1) 추적 파일 수정 (OAuth·MCP 공통 입력)
    fs.appendFileSync(path.join(clone, "server/src/request-guard.mjs"), "\n// dirty\n");
    for (const product of ["oauth", "mcp"]) {
      const out = path.join(dir, `modified-${product}.zip`);
      const r = runBuilder(clone, product, out, { env });
      assert.notEqual(r.status, 0, `${product}: 수정된 입력이 있는데 통과했다`);
      assert.equal(fs.existsSync(out), false);
    }
    git(["checkout", "--quiet", "--", "server/src/request-guard.mjs"], clone);
    // 2) 추적 안 된 파일
    fs.writeFileSync(path.join(clone, "server/oauth/zz-untracked.mjs"), "export {};\n");
    for (const product of ["oauth", "mcp"]) {
      const out = path.join(dir, `untracked-${product}.zip`);
      const r = runBuilder(clone, product, out, { env });
      assert.notEqual(r.status, 0, `${product}: 추적 안 된 파일이 있는데 통과했다`);
      assert.equal(fs.existsSync(out), false);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("오프라인: 서로 다른 두 위치·umask·시간대에서 같은 HEAD는 같은 zip(같은 sha256)이 나온다", () => {
  const dir = tmp();
  try {
    const cloneA = path.join(dir, "site-a", "repo");
    const cloneB = path.join(dir, "site-b-longer-name", "nested", "repo");
    fs.mkdirSync(path.dirname(cloneA), { recursive: true });
    fs.mkdirSync(path.dirname(cloneB), { recursive: true });
    const head = cloneHead(cloneA);
    assert.equal(cloneHead(cloneB), head);
    const env = { BUILD_PACKAGE_SKIP_NPM: "1" };
    for (const product of ["mcp", "oauth"]) {
      const a = runBuilder(cloneA, product, path.join(dir, `a-${product}.zip`), { umask: "077", tz: "Asia/Seoul", env });
      assert.equal(a.status, 0, `${product} A 빌드 실패: ${a.stderr}`);
      const b = runBuilder(cloneB, product, path.join(dir, `b-${product}.zip`), { umask: "002", tz: "America/Los_Angeles", env });
      assert.equal(b.status, 0, `${product} B 빌드 실패: ${b.stderr}`);
      assert.equal(field(a.stdout, "head_sha"), head);
      assert.equal(field(b.stdout, "head_sha"), head);
      assert.match(field(a.stdout, "package_sha256") ?? "", /^[0-9a-f]{64}$/);
      assert.equal(field(a.stdout, "package_sha256"), field(b.stdout, "package_sha256"), `${product}: 해시가 다르다 (재현성 실패)`);
      assert.equal(field(a.stdout, "package_bytes"), field(b.stdout, "package_bytes"));
      assert.ok(fs.readFileSync(path.join(dir, `a-${product}.zip`)).equals(fs.readFileSync(path.join(dir, `b-${product}.zip`))), `${product}: zip 바이트가 다르다`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------- 네트워크 시험 (LAMBDA_ZIP_REPRO_NET=1, npm ci 필요) ----------

const netSkip = !NET ? "NOT_RUN: LAMBDA_ZIP_REPRO_NET=1 이 아니라 npm ci 시험을 건너뜀" : !HAS_UNZIP ? "NOT_RUN: unzip 없음" : false;

test("네트워크: 실제 의존성 설치로 두 제품을 두 위치에서 만들면 같은 해시이고 개발 의존성·시험 파일·비밀 파일이 없다", { skip: netSkip }, () => {
  const dir = tmp();
  try {
    const cloneA = path.join(dir, "net-a");
    const cloneB = path.join(dir, "net-b");
    cloneHead(cloneA);
    cloneHead(cloneB);
    for (const product of ["oauth", "mcp"]) {
      const a = runBuilder(cloneA, product, path.join(dir, `a-${product}.zip`), { umask: "077", tz: "Asia/Seoul" });
      const b = runBuilder(cloneB, product, path.join(dir, `b-${product}.zip`), { umask: "002", tz: "America/Los_Angeles" });
      assert.equal(a.status, 0, `${product} A 실패: ${a.stderr}`);
      assert.equal(b.status, 0, `${product} B 실패: ${b.stderr}`);
      assert.match(a.stderr, /deps=npm-ci/, "운영 의존성이 설치되지 않았다");
      assert.equal(field(a.stdout, "package_sha256"), field(b.stdout, "package_sha256"), `${product}: 실제 의존성 빌드 해시가 다르다`);
      const list = spawnSync("unzip", ["-Z1", path.join(dir, `a-${product}.zip`)], { encoding: "utf8" }).stdout.trim().split("\n");
      assert.ok(!list.some((f) => /(^|\/)\.env([.].*)?$/.test(f) || /(^|\/)\.git\//.test(f)), "환경·git 파일이 zip에 있다");
      assert.ok(!list.some((f) => !f.includes("/node_modules/") && /\.(test|spec)\.m?js$|(^|\/)__tests__\//.test(f)), "시험 파일이 zip에 있다");
      if (product === "oauth") {
        assert.ok(list.includes("server/oauth/lambda-handler.mjs"), "OAuth 진입점 누락");
        assert.ok(list.includes("server/src/request-guard.mjs"), "request-guard 누락");
        const lock = JSON.parse(fs.readFileSync(path.join(cloneA, "server/package-lock.json"), "utf8"));
        const devKeys = Object.entries(lock.packages ?? {}).filter(([, v]) => v.dev === true).map(([k]) => k);
        for (const key of devKeys) {
          assert.ok(!list.some((f) => f.startsWith(`server/${key}/`)), `개발 의존성이 zip에 있다: ${key}`);
        }
      } else {
        assert.ok(list.includes("server/src/lambda.mjs"), "MCP 진입점 누락");
      }
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
