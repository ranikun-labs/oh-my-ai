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
  "server/package.json",
  "server/package-lock.json",
  "scripts/lib",
  "contracts/model-policy.schema.json",
  "contracts/tech-hive-check.schema.json",
  "contracts/knowledge-resolve.schema.json",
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

  test("필수 파일(계약 3개·설정·서버 소스·scripts/lib)이 모두 PACKAGE_PATHS에 있고 저장소에 실제로 있다", () => {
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

describe("GitHub 읽기 토큰 전달 (정적 검사, 값은 다루지 않는다)", () => {
  const lines = script.split("\n");
  const tokenLines = lines.map((l, i) => [l, i]).filter(([l]) => /OHMYAI_GITHUB_TOKEN|GITHUB_TOKEN_VALUE/.test(l));
  const workflow = fs.readFileSync(path.join(repoRoot, ".github", "workflows", "remote-harness-lambda-deploy.yml"), "utf8");

  test("스크립트가 OHMYAI_GITHUB_TOKEN을 함수 환경변수 갱신 파일에 넣는다", () => {
    // RPL-357: write_env_file은 선택 변수를 extra 문자열로 모은 뒤 env 파일 printf에 붙인다.
    // 토큰 키·값 조립 줄과, 그 extra를 env 파일(\$ENV_FILE)에 쓰는 줄을 둘 다 확인한다.
    assert.match(script, /extra="\$extra,\\"OHMYAI_GITHUB_TOKEN\\":\\"\$GITHUB_TOKEN_VALUE\\""/);
    assert.match(script, /"\$extra" > "\$ENV_FILE"/);
    assert.match(script, /resolve_github_token "\$exists"/);
    assert.ok(script.indexOf("resolve_github_token") < script.indexOf("write_env_file \"$cur_host\""), "토큰 결정이 env 파일 쓰기보다 뒤에 있다");
  });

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
  });
});
