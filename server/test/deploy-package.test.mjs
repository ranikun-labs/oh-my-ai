// 배포 패키지 점검 (RPL-357 후속). AWS를 호출하지 않는다.
// server/deploy/lambda-pilot.sh 의 PACKAGE_PATHS 와 zip 대상 디렉터리를 읽어, 서버가 런타임에 필요로 하는 파일이 빠지지 않았는지 확인한다.
// 1) 필수 파일 목록이 PACKAGE_PATHS 에 있다. 2) lambda.mjs 에서 상대 import를 따라간 모든 파일이 패키지 안에 있다.
// 3) 실제로 같은 목록을 임시 스테이지로 복사하고 zip 목록을 만든 뒤, 스테이지에서 buildTools 를 불러 세 도구가 모두 등록되는지 본다.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { after, describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..", "..");
const script = fs.readFileSync(path.join(repoRoot, "server", "deploy", "lambda-pilot.sh"), "utf8");

const packageBlock = /PACKAGE_PATHS=\(([\s\S]*?)\)/.exec(script);
const PACKAGE_PATHS = packageBlock ? packageBlock[1].replace(/\\\n/g, " ").split(/\s+/).filter(Boolean) : [];
const zipBlock = /zip -qr -X "\$PKG_ZIP" ([a-z ]+?) \)/.exec(script);
const ZIP_ROOTS = zipBlock ? zipBlock[1].trim().split(/\s+/) : [];

// 런타임에 항상 필요한 파일. JSON 계약·설정은 import 로 드러나지 않으므로 목록으로 강제한다.
const REQUIRED = [
  "server/src",
  "server/document-hub",
  "server/package.json",
  "server/package-lock.json",
  "scripts/lib/knowledge-github.mjs",
  "scripts/lib/knowledge-tarball.mjs",
  "contracts/model-policy.schema.json",
  "contracts/tech-hive-check.schema.json",
  "contracts/knowledge-resolve.schema.json",
  "contracts/document-hub-tools.schema.json",
  "config/knowledge-repos.json",
];

const covered = rel => PACKAGE_PATHS.some(p => rel === p || rel.startsWith(`${p}/`));
const zipCovered = rel => ZIP_ROOTS.includes(rel.split("/")[0]);

// 상대 import 를 따라가 도달 가능한 로컬 파일 집합을 만든다(node_modules 제외).
function localClosure(entry) {
  const seen = new Set();
  const queue = [path.join(repoRoot, entry)];
  const re = /(?:from\s+|import\s*\(\s*|import\s+)["'](\.{1,2}\/[^"']+)["']/g;
  while (queue.length) {
    const file = queue.pop();
    if (seen.has(file)) continue;
    seen.add(file);
    const text = fs.readFileSync(file, "utf8");
    for (const m of text.matchAll(re)) {
      const target = path.resolve(path.dirname(file), m[1]);
      queue.push(target);
    }
  }
  return [...seen].map(f => path.relative(repoRoot, f));
}

describe("배포 패키지 목록 (lambda-pilot.sh)", () => {
  test("PACKAGE_PATHS와 zip 대상 디렉터리를 스크립트에서 읽을 수 있다", () => {
    assert.ok(PACKAGE_PATHS.length > 0, "PACKAGE_PATHS 를 읽지 못했다");
    assert.ok(ZIP_ROOTS.length > 0, "zip 대상 디렉터리를 읽지 못했다");
  });

  test("필수 파일(계약·설정·서버 소스·scripts/lib)이 모두 PACKAGE_PATHS에 있고 저장소에 실제로 있다", () => {
    for (const rel of REQUIRED) {
      assert.ok(PACKAGE_PATHS.includes(rel), `PACKAGE_PATHS 에 없다: ${rel}`);
      assert.ok(fs.existsSync(path.join(repoRoot, rel)), `저장소에 없다: ${rel}`);
    }
  });

  test("lambda.mjs 에서 상대 import로 도달하는 모든 파일이 패키지와 zip 안에 있다", () => {
    const files = localClosure("server/src/lambda.mjs");
    assert.ok(files.includes(path.join("scripts", "lib", "knowledge-github.mjs")), "knowledge-github.mjs 가 import 경로에 없다(점검 방법 확인)");
    const missing = files.filter(f => !covered(f) || !zipCovered(f));
    assert.deepEqual(missing, [], "패키지에 빠진 import 대상");
  });

  test("build-package.sh의 PACKAGE_PATHS가 lambda-pilot.sh와 같다", () => {
    const build = fs.readFileSync(path.join(repoRoot, "scripts", "deploy", "build-package.sh"), "utf8");
    assert.equal(/PACKAGE_PATHS=\(([\s\S]*?)\)/.exec(build)[1], packageBlock[1]);
  });

  test("zip 대상에 config 가 있다(허용 레포 목록은 config/ 아래에 있다)", () => {
    assert.ok(ZIP_ROOTS.includes("config"));
    assert.ok(ZIP_ROOTS.includes("contracts"));
    assert.ok(ZIP_ROOTS.includes("scripts"));
    assert.ok(ZIP_ROOTS.includes("server"));
  });

  test("배포 스모크 점검이 knowledge_resolve 등록을 확인한다(격리된 도구가 조용히 빠지는 것을 막는다)", () => {
    assert.match(script, /list\.body\.includes\('"knowledge_resolve"'\)/);
  });
});

// RPL-357: 노출 게이트 플래그는 점검 프로세스 안에만 있다. 운영 함수 환경 갱신 파일에는 절대 넣지 않는다.
describe("Knowledge 노출 플래그 경계 (정적 검사, AWS 없음)", () => {
  const buildScript = fs.readFileSync(path.join(repoRoot, "scripts", "deploy", "build-package.sh"), "utf8");
  const smokeStart = script.indexOf("smoke_check_package() {");
  const smokeEnd = script.indexOf("\n}\n", smokeStart);
  const smokeBody = script.slice(smokeStart, smokeEnd);
  const envStart = script.indexOf("write_env_file() {");
  const envBody = script.slice(envStart, script.indexOf("\n}\n", envStart));

  test("운영 함수 환경 갱신 파일(write_env_file)에는 OHMYAI_KNOWLEDGE_TOOL이 없다", () => {
    assert.ok(envStart > 0, "write_env_file 을 찾지 못했다");
    assert.equal(envBody.includes("OHMYAI_KNOWLEDGE_TOOL"), false);
  });

  test("OHMYAI_KNOWLEDGE_TARBALL(압축 묶음 읽기)은 배포 스크립트와 workflow 어디에도 없다(기본 꺼짐, RPL-294)", () => {
    const dir = path.join(repoRoot, ".github", "workflows");
    const workflows = fs.readdirSync(dir).map(f => fs.readFileSync(path.join(dir, f), "utf8"));
    for (const text of [script, buildScript, ...workflows]) assert.equal(text.includes("OHMYAI_KNOWLEDGE_TARBALL"), false);
  });

  test("OHMYAI_KNOWLEDGE_TOOL=on은 lambda-pilot.sh 패키지 점검 안에서만 설정된다", () => {
    assert.ok(smokeStart > 0, "smoke_check_package 를 찾지 못했다");
    assert.equal(smokeBody.includes('OHMYAI_KNOWLEDGE_TOOL: "on"'), true, "ON 점검이 플래그를 주지 않는다");
    // 스크립트 전체에서 이 플래그를 켜는 곳은 점검 한 곳뿐이다.
    assert.equal(script.split('OHMYAI_KNOWLEDGE_TOOL: "on"').length - 1, 1);
    assert.equal(script.includes("OHMYAI_KNOWLEDGE_TOOL=on"), false, "셸 변수로 플래그를 켜는 경로가 있다");
  });

  test("lambda-pilot.sh와 build-package.sh 모두 OFF 점검이 '알 수 없는 도구' 거부 사유를 확인한다", () => {
    for (const text of [smokeBody, buildScript]) {
      assert.ok(text.includes("callOff.body.includes(\"알 수 없는 도구: knowledge_resolve\")"), "OFF 거부 사유 단언이 없다");
      assert.ok(text.includes("!listOff.body.includes('\"knowledge_resolve\"')"), "OFF 목록 미노출 단언이 없다");
    }
  });

  test("build-package.sh 패키지 점검도 플래그 ON 점검을 가진다(모듈 포함 확인)", () => {
    assert.equal(buildScript.includes('OHMYAI_KNOWLEDGE_TOOL: "on"'), true);
  });
});

describe("GitHub 읽기 토큰 전달 (가짜 배포 실행과 정적 검사, 실제 값·AWS 없음)", () => {
  const lines = script.split("\n");
  const tokenLines = lines.map((l, i) => [l, i]).filter(([l]) => /OHMYAI_GITHUB_TOKEN|GITHUB_TOKEN_VALUE/.test(l));
  const workflow = fs.readFileSync(path.join(repoRoot, ".github", "workflows", "remote-harness-lambda-deploy.yml"), "utf8");

  // RPL-547: 줄 모양이 아니라 동작을 본다. 실제 main deploy 흐름을 돌리고, AWS 호출 함수(aws_cli)와 주변 단계만 가짜로 바꾼다.
  // 함수 생성·설정 갱신 호출에 넘어간 --environment 파일을 그 시점에 복사해 확인한다. 값은 모두 가짜다.
  const STUBS = String.raw`
aws_probe() { "$@"; }
aws_cli() {
  printf '%s\n' "$*" >> "$CAPTURE/args.txt"
  case "$*" in
    *RevisionId*) printf 'fake-revision' ;;
    *Environment.Variables.OHMYAI_GITHUB_TOKEN*) printf '%s' "$FAKE_EXISTING_GH" ;;
    *Environment.Variables.REMOTE_HARNESS_PILOT_TOKEN*) printf 'fakepilot' ;;
    *Environment.Variables.REMOTE_HARNESS_ALLOWED_HOSTS*) printf 'old.example.test' ;;
  esac
  while [ "$#" -gt 0 ]; do
    if [ "$1" = "--environment" ]; then
      n=$(($(ls "$CAPTURE" | grep -c '^env-' || true) + 1))
      cp "$(printf '%s' "$2" | sed 's,^file://,,')" "$CAPTURE/env-$n.json"
    fi
    shift
  done
}
function_exists() { [ "$FAKE_EXISTS" = 1 ]; }
deploy_source_sha() { printf 'fakesha'; }
ensure_url() { URL_HOST="new.example.test"; }
read_concurrency_strict() { printf '2'; }
for f in check_account require_cmd check_package_inputs_clean validate_url_mode resolve_oauth_env \
  preflight_deploy_ownership preflight_url_mode guard_not_stopped resolve_knowledge_env build_package smoke_check_package \
  ensure_role ensure_log_group ensure_url_permission ensure_budgets verify_deploy_sha print_deploy_summary; do
  eval "$f() { :; }"
done
`;

  function runDeploy({ exists, input = "", existing = "None" }) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "deploy-token-"));
    try {
      const body = script.replace(/\nmain "\$@"\s*$/, "\n");
      assert.notEqual(body, script, "스크립트 끝의 main 호출을 찾지 못했다");
      // 가짜로 바꾸지 못한 경로가 진짜 AWS CLI에 닿지 않게 PATH 맨 앞에 항상 실패하는 aws를 둔다.
      const bin = path.join(dir, "bin");
      const capture = path.join(dir, "capture");
      fs.mkdirSync(bin);
      fs.mkdirSync(capture);
      fs.writeFileSync(path.join(bin, "aws"), "#!/bin/sh\nexit 97\n", { mode: 0o755 });
      const file = path.join(dir, "run.sh");
      fs.writeFileSync(file, body + STUBS + 'main deploy --account 000000000000 --name fake-fn' + (exists ? '' : ' --reserved-concurrency 2') + '\n');
      // 스크립트는 같은 폴더의 개인정보 안내 확인 파일을 source한다 (RPL-633). 실제 파일을 같은 폴더에 둔다. 없으면 스크립트가 멈춘다.
      fs.copyFileSync(path.join(repoRoot, "server", "deploy", "document-notice-check.sh"), path.join(dir, "document-notice-check.sh"));
      // 호출자의 환경변수(실제 토큰·배포 설정)는 물려주지 않는다.
      const r = spawnSync("bash", [file], {
        encoding: "utf8",
        timeout: 30000,
        env: {
          PATH: bin + path.delimiter + process.env.PATH, HOME: dir, TMPDIR: dir, CAPTURE: capture,
          FAKE_EXISTS: exists ? "1" : "0", FAKE_EXISTING_GH: existing, OHMYAI_GITHUB_TOKEN: input,
        },
      });
      const envs = fs.readdirSync(capture).filter(f => f.startsWith("env-")).sort()
        .map(f => JSON.parse(fs.readFileSync(path.join(capture, f), "utf8")).Variables);
      assert.equal(r.status, 0, "가짜 배포가 실패했다: " + r.stderr);
      const args = fs.readFileSync(path.join(capture, "args.txt"), "utf8");
      return { envs, visible: r.stdout + r.stderr + args };
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  for (const [name, opts, expected] of [
    ["새 함수: 실행 환경의 토큰을 넣는다", { exists: false, input: "fake_input_token" }, "fake_input_token"],
    ["기존 함수: 실행 환경의 토큰이 함수에 있던 값보다 우선한다", { exists: true, input: "fake_input_token", existing: "fake_existing_token" }, "fake_input_token"],
    ["기존 함수: 입력이 없으면 함수에 있던 토큰을 유지한다", { exists: true, existing: "fake_existing_token" }, "fake_existing_token"],
    ["둘 다 없으면 키를 넣지 않는다", { exists: true }, undefined],
  ]) {
    test(`함수에 넘기는 환경변수 파일의 OHMYAI_GITHUB_TOKEN — ${name}`, () => {
      const { envs, visible } = runDeploy(opts);
      // 첫 반영(생성 또는 갱신)과 Function URL 호스트 반영, 두 번 모두 토큰이 있어야 한다(뒤의 갱신이 지우지 않는다).
      assert.equal(envs.length, 2, "환경변수 파일을 넘긴 횟수가 다르다");
      for (const env of envs) {
        assert.equal(env.OHMYAI_GITHUB_TOKEN, expected);
        assert.equal("OHMYAI_GITHUB_TOKEN" in env, expected !== undefined);
      }
      assert.equal(/fake_(input|existing)_token/.test(visible), false, "토큰 값이 출력이나 AWS 명령 인자에 나왔다");
    });
  }

  test("토큰 값(변수 확장)을 출력하는 줄이 없다: echo·log·warn·die·record·>&2·xtrace", () => {
    const expansion = /\$\{?(GITHUB_TOKEN_VALUE|OHMYAI_GITHUB_TOKEN)\b/;
    const output = /\b(echo|log|warn|die|record|printf)\b.*(>&2|\bstdout\b)?|>&2/;
    for (const l of lines) {
      if (/^\s*#/.test(l)) continue;
      if (!expansion.test(l)) continue;
      // 값을 env 파일에 쓰는 printf 줄만 허용한다(> "$ENV_FILE"). 출력 명령은 어떤 줄에서도 값을 펼치지 않는다.
      const writesOnlyToEnvFile = /printf\b/.test(l) && /"\$ENV_FILE"/.test(l);
      // 출력 명령 뒤에 값 확장이 오면 출력이다. 조건문(앞)에서만 쓰는 줄은 허용한다.
      const m = /\b(echo|log|warn|die|record|printf)\b|>&2/.exec(l);
      const expIdx = l.search(expansion);
      const isOutput = m !== null && expIdx > m.index && !writesOnlyToEnvFile;
      assert.equal(isOutput, false, `값을 출력할 수 있는 줄: ${l.trim()}`);
    }
    assert.equal(/set -x|set -o xtrace/.test(script), false, "set -x 가 있다");
  });

  test("토큰 값을 env 파일 외의 파일이나 표준 출력으로 보내는 리다이렉션이 없다", () => {
    for (const [l] of tokenLines) {
      if (/GITHUB_TOKEN_VALUE|\$OHMYAI_GITHUB_TOKEN/.test(l) && /(>>|>)\s*(?!"\$ENV_FILE")\S/.test(l)) {
        assert.fail(`토큰이 다른 대상으로 리다이렉션된다: ${l.trim()}`);
      }
    }
  });

  test("워크플로는 secret을 deploy 실행 단계 env에만 넘긴다", () => {
    const runIdx = workflow.indexOf("- name: Run lambda-pilot.sh");
    assert.ok(runIdx > 0);
    const stepEnd = workflow.indexOf("\n      - name:", runIdx + 1);
    const step = workflow.slice(runIdx, stepEnd < 0 ? undefined : stepEnd);
    assert.ok(step.includes("OHMYAI_GITHUB_TOKEN: ${{ secrets.OHMYAI_GITHUB_TOKEN }}"));
    assert.equal(workflow.split("secrets.OHMYAI_GITHUB_TOKEN").length - 1, 1, "secret 참조가 한 곳이 아니다");
    assert.equal(/echo[^\n]*secrets\.OHMYAI_GITHUB_TOKEN/.test(workflow), false);
  });
});

describe("임시 스테이지에서 실제 등록 확인 (AWS 없음)", () => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "pkg-check-"));
  after(() => fs.rmSync(work, { recursive: true, force: true }));
  const stage = path.join(work, "stage");

  test("PACKAGE_PATHS 만 복사한 스테이지에서 zip 목록과 buildTools 등록이 맞다", async () => {
    for (const rel of PACKAGE_PATHS) {
      const src = path.join(repoRoot, rel);
      const dst = path.join(stage, rel);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.cpSync(src, dst, { recursive: true });
    }

    // zip 목록 (스크립트와 같은 대상). zip 이 없으면 이 단계만 건너뛴다.
    const zipOut = path.join(work, "lambda.zip");
    const zip = spawnSync("zip", ["-qr", "-X", zipOut, ...ZIP_ROOTS], { cwd: stage, encoding: "utf8" });
    if (zip.error || zip.status !== 0) {
      console.log(`zip 실행 불가, zip 목록 점검 생략: ${zip.error?.message ?? zip.stderr}`);
    } else {
      const list = spawnSync("unzip", ["-Z1", zipOut], { encoding: "utf8" }).stdout.split("\n");
      for (const must of ["config/knowledge-repos.json", "contracts/knowledge-resolve.schema.json", "scripts/lib/knowledge-github.mjs", "server/src/lambda.mjs"]) {
        assert.ok(list.includes(must), `zip 에 없다: ${must}`);
      }
    }

    // 의존성: 저장소의 node_modules 를 스테이지에 연결해 @modelcontextprotocol/sdk 를 해석하게 한다(복사하지 않는다).
    const nm = path.join(repoRoot, "server", "node_modules");
    assert.ok(fs.existsSync(nm), "server/node_modules 가 없다(npm ci 필요)");
    fs.symlinkSync(nm, path.join(stage, "server", "node_modules"), "dir");

    const app = await import(pathToFileURL(path.join(stage, "server", "src", "app.mjs")).href);
    // knowledge_resolve는 노출 게이트(OHMYAI_KNOWLEDGE_TOOL=on) 뒤에 있으므로 검사 환경에서 켠다.
    const tools = app.buildTools({ env: { OHMYAI_KNOWLEDGE_TOOL: "on" } }).map(t => t.name);
    for (const name of ["model_policy", "tech_hive_check_draft", "knowledge_resolve"]) {
      assert.ok(tools.includes(name), `스테이지에서 도구가 빠졌다: ${name} (목록: ${tools.join(", ")})`);
    }

    // 문서 허브 도구(RPL-633)는 준비에 실패하면 조용히 빠진다. 켠 상태로 실제 SDK까지 읽어 목록에 나오는지 본다. AWS는 부르지 않는다.
    const { createLambdaHandler } = await import(pathToFileURL(path.join(stage, "server", "src", "lambda.mjs")).href);
    const handler = createLambdaHandler({
      OAUTH_MCP_AUTH: "on", OAUTH_RESOURCE_METADATA_URL: "https://mcp.example.test/prm", REMOTE_HARNESS_ALLOWED_HOSTS: "mcp.example.test",
      OHMYAI_DOCUMENT_HUB_TOOLS: "on", OHMYAI_DOCUMENT_HUB_FUNCTION: "example-document-hub",
      // 허용 계정 목록(RPL-633)에 시험 계정 "acct"의 해시를 넣는다. 목록 밖이면 도구가 보이지 않는다.
      OHMYAI_DOCUMENT_HUB_ACCOUNT_HASHES: "c1f0f746076cf9373897b593e9e4e5609778cb37b8e467c589b3b77f129c21b2",
    }, { verifyAccess: async () => ({ ok: true, accountId: "acct", clientId: "c", grantId: "g", scope: "mcp:read" }) });
    const listed = await handler({
      rawPath: "/mcp", requestContext: { http: { method: "POST", sourceIp: "203.0.113.10" } },
      headers: { host: "mcp.example.test", authorization: "Bearer test", "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    assert.equal(JSON.parse(listed.body).result.tools.filter(t => t.name.startsWith("document_hub_")).length, 6);
  });
});

// RPL-357: 배포 묶음 목록은 lambda-pilot.sh와 build-package.sh가 같아야 하고, 묶음에 든 서버 파일(src·oauth·document-hub)의
// import와 읽는 데이터 파일이 모두 묶음 안에서 해결돼야 한다. 목록에 실제로 필요 없는 파일이 있으면 실패한다(정적 검사, AWS 없음).
describe("배포 묶음 목록 일치와 전이 폐쇄 (RPL-357)", () => {
  const readList = rel => {
    const text = fs.readFileSync(path.join(repoRoot, rel), "utf8");
    const m = /PACKAGE_PATHS=\(([\s\S]*?)\)/.exec(text);
    return m ? m[1].replace(/\\\n/g, " ").split(/\s+/).filter(Boolean) : [];
  };
  const pilotList = readList(path.join("server", "deploy", "lambda-pilot.sh"));
  const buildList = readList(path.join("scripts", "deploy", "build-package.sh"));
  const DATA_ROOT = /^(scripts|contracts|skills|capabilities|config)\//;
  // 설정 파일은 path.resolve 세그먼트로 읽어 문자열 리터럴 추적에 잡히지 않는다. knowledge-resolve.mjs가 읽는다.
  const READ_BY_SEGMENTS = ["config/knowledge-repos.json"];
  const bundleServerDirs = ["server/src", "server/oauth", "server/document-hub"];

  const resolveLiteral = (fromRel, spec) => {
    const bases = [];
    if (spec.startsWith(".")) bases.push(path.resolve(repoRoot, path.dirname(fromRel), spec));
    if (DATA_ROOT.test(spec)) bases.push(path.resolve(repoRoot, spec));
    for (const base of bases) {
      for (const cand of [base, `${base}.mjs`, `${base}.js`, `${base}.cjs`, `${base}.json`, path.join(base, "index.mjs")]) {
        if (fs.existsSync(cand) && fs.statSync(cand).isFile()) return path.relative(repoRoot, cand);
      }
    }
    return null;
  };
  // 묶음의 서버 파일에서 시작해 문자열 리터럴 경로를 따라간 저장소 파일(데이터·scripts)의 집합.
  function bundleNeeds() {
    const serverFiles = [];
    const walk = rel => {
      for (const e of fs.readdirSync(path.join(repoRoot, rel), { withFileTypes: true })) {
        const child = path.join(rel, e.name);
        if (e.isDirectory()) { if (e.name !== "test" && e.name !== "node_modules") walk(child); }
        else if (/\.(mjs|js|cjs)$/.test(e.name)) serverFiles.push(child);
      }
    };
    for (const d of bundleServerDirs) walk(d);
    const seen = new Set();
    const queue = [...serverFiles];
    while (queue.length) {
      const rel = queue.pop();
      const text = fs.readFileSync(path.join(repoRoot, rel), "utf8");
      for (const m of text.matchAll(/"([^"\n]{1,300})"|'([^'\n]{1,300})'|`([^`\n]{1,300})`/g)) {
        const spec = m[1] ?? m[2] ?? m[3];
        if (!(spec.startsWith(".") || DATA_ROOT.test(spec))) continue;
        const target = resolveLiteral(rel, spec);
        if (!target || seen.has(target)) continue;
        seen.add(target);
        if (/\.(mjs|js|cjs)$/.test(target)) queue.push(target);
      }
    }
    return [...seen].filter(f => !f.startsWith("server/")).sort();
  }
  const covered = (list, rel) => list.some(p => rel === p || rel.startsWith(`${p}/`));
  const needs = bundleNeeds();

  test("lambda-pilot.sh와 build-package.sh의 PACKAGE_PATHS가 같다", () => {
    assert.ok(pilotList.length > 0 && buildList.length > 0, "PACKAGE_PATHS 를 읽지 못했다");
    assert.deepEqual(buildList, pilotList);
  });

  test("묶음 목록에 scripts/ 디렉터리 통째 항목이 없다(scripts/lib 같은 항목 금지)", () => {
    const dirs = pilotList.filter(p => DATA_ROOT.test(p) && fs.statSync(path.join(repoRoot, p)).isDirectory());
    assert.deepEqual(dirs, []);
  });

  test("묶음의 서버 파일이 import·읽는 저장소 파일이 모두 묶음 안에 있다(빠짐 없음)", () => {
    assert.ok(needs.length >= 20, `전이 폐쇄가 비정상적으로 작다: ${needs.length}`);
    const missing = needs.filter(f => !covered(pilotList, f));
    assert.deepEqual(missing, [], "묶음에서 빠진 파일");
  });

  test("묶음 목록의 scripts·contracts·skills·capabilities·config 항목은 실제로 필요한 파일뿐이다(남음 없음)", () => {
    const allowed = new Set([...needs, ...READ_BY_SEGMENTS]);
    const extra = pilotList.filter(p => DATA_ROOT.test(p) && !allowed.has(p));
    assert.deepEqual(extra, [], "묶음에 불필요한 파일");
  });
});
