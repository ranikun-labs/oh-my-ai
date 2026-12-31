#!/usr/bin/env node
// RPL-541 중앙 실행 판정 시험. 가짜 facts·가짜 transport 만 쓴다. 네트워크·실제 모델 호출 없음.
import assert from "node:assert/strict";
import { CENTRAL_REPOS, centralBaselineCandidates, centralBaselineLine, classifyCentralPath, decideCentralRun, findCentralBaseline, isCentralAllowedPath, isCentralBlockedPath, judgeCentralFacts, judgeCentralPaths, parseCentralInput } from "./lib/auto-review-central.mjs";

const HEAD = "a".repeat(40);
const OTHER = "c".repeat(40);
const REPO = "ranikun-labs/platform-services";
const okFacts = { state: "open", merged: false, baseRef: "dev", fork: false, visibility: "public", headSha: HEAD };
const okPaths = ["src/test/feature/report.test.ts", "docs/notes.md"];

let passed = 0;
function t(name, fn) {
  fn();
  passed += 1;
  console.log(`PASS ${name}`);
}
const run = (over = {}) => decideCentralRun({ repo: REPO, pr: 12, depth: "light", head: HEAD, facts: okFacts, paths: okPaths, priorRuns: [], ...over });

t("허용 목록은 저장소 14개이고 oh-my-ai 와 대소문자·비슷한 다른 이름을 거절한다", () => {
  assert.equal(CENTRAL_REPOS.length, 14);
  assert.ok(!CENTRAL_REPOS.includes("ranikun-labs/oh-my-ai"));
  for (const bad of ["ranikun-labs/oh-my-ai", "ranikun-labs/Carelog-BE", "RANIKUN-LABS/carelog-be", "ranikun-labs/oh-my-ai-be"]) {
    assert.equal(run({ repo: bad }).call, false, bad);
  }
});

t("design-system 은 main 을 허용하고, 다른 저장소의 main 과 oh-my-ai-fe 의 main 은 거절한다", () => {
  const mainFacts = { ...okFacts, baseRef: "main" };
  assert.equal(run({ repo: "ranikun-labs/design-system", facts: mainFacts }).call, true);
  assert.equal(run({ repo: "ranikun-labs/design-system", facts: { ...okFacts, baseRef: "release" } }).call, false);
  assert.equal(run({ repo: "ranikun-labs/oh-my-ai-fe", facts: mainFacts }).call, false);
  assert.equal(run({ repo: "ranikun-labs/oh-my-ai-fe", facts: okFacts }).call, true);
});

t("입력이 없으면 사실 판정도 막는다(fail-closed)", () => {
  assert.equal(judgeCentralFacts(okFacts, null).ok, false);
});

t("허용 목록 밖 저장소는 호출 0회", () => {
  const r = run({ repo: "ranikun-labs/oh-my-ai" });
  assert.equal(r.call, false);
  assert.ok(r.reasons.some((x) => x.includes("허용 목록")));
});

t("포크 PR 은 호출 0회", () => {
  const r = run({ facts: { ...okFacts, fork: true } });
  assert.equal(r.call, false);
  assert.ok(r.reasons.some((x) => x.includes("포크")));
});

t("확인 불가 포크 값(undefined)도 호출 0회", () => {
  assert.equal(run({ facts: { ...okFacts, fork: undefined } }).call, false);
});

t("비공개 저장소는 호출 0회", () => {
  const r = run({ facts: { ...okFacts, visibility: "private" } });
  assert.equal(r.call, false);
  assert.ok(r.reasons.some((x) => x.includes("공개")));
});

t("dev 가 아닌 대상 브랜치는 호출 0회(다른 저장소의 main 포함)", () => {
  const r = run({ facts: { ...okFacts, baseRef: "main" } });
  assert.equal(r.call, false);
  assert.ok(r.reasons.some((x) => x.includes("허용 목록 밖")));
});

t("닫힌 PR 은 호출 0회", () => {
  assert.equal(run({ facts: { ...okFacts, state: "closed" } }).call, false);
});

t("GitHub 현재 HEAD 가 입력 HEAD 와 다르면 호출 0회", () => {
  const r = run({ facts: { ...okFacts, headSha: OTHER } });
  assert.equal(r.call, false);
  assert.ok(r.reasons.some((x) => x.includes("HEAD")));
});

t("사실 조회 실패(facts null)면 호출 0회", () => {
  assert.equal(run({ facts: null }).call, false);
});

t("차단 경로(인증·IAM·토큰·비밀·마이그레이션·삭제·배포·Terraform)는 호출 0회", () => {
  for (const p of [
    "services/auth/login.ts",
    "infra/iam/role.json",
    "src/Token/refresh.ts",
    "config/SECRET_values.yaml",
    "db/migration/V12__add.sql",
    "api/schema.sql",
    "users/withdrawal.ts",
    "src/erase/job.ts",
    "ops/deploy.sh",
    "envs/dev/main.tf",
    "envs/dev/prod.tfvars",
    ".github/workflows/release.yml",
    "src/permission/guard.ts",
  ]) {
    const r = run({ paths: [...okPaths, p] });
    assert.equal(r.call, false, p);
  }
});

t("대소문자 변형(AUTH·Terraform)도 차단한다", () => {
  assert.equal(isCentralBlockedPath("Services/AUTH/x.ts"), true);
  assert.equal(isCentralBlockedPath("ENVS/DEV/MAIN.TF"), true);
});

t("비정규 경로(절대·..·역슬래시·빈 세그먼트)는 차단한다", () => {
  for (const p of ["/etc/passwd", "a/../b.ts", "a\\b.ts", "a//b.ts", ""]) assert.equal(isCentralBlockedPath(p), true, p);
});

t("변경 파일 목록이 비었거나 확인 불가면 호출 0회", () => {
  assert.equal(judgeCentralPaths([]).ok, false);
  assert.equal(judgeCentralPaths(null).ok, false);
  assert.equal(run({ paths: [] }).call, false);
});

t("같은 저장소·PR·HEAD·깊이의 성공 실행이 있으면 호출 0회(중복)", () => {
  const r = run({ priorRuns: ["success"] });
  assert.equal(r.call, false);
  assert.ok(r.reasons.some((x) => x.includes("중복")));
});

t("진행 중 실행이 있어도 호출 0회", () => {
  assert.equal(run({ priorRuns: ["in_progress"] }).call, false);
});

t("이전 실행 조회 실패(null)면 중복 여부를 모르므로 호출 0회", () => {
  assert.equal(run({ priorRuns: null }).call, false);
});

t("입력 형식 오류: 깊이·PR 번호·HEAD 형식", () => {
  assert.equal(parseCentralInput({ repo: REPO, pr: "12abc", depth: "light", head: HEAD }).ok, false);
  assert.equal(parseCentralInput({ repo: REPO, pr: 12, depth: "xhigh", head: HEAD }).ok, false);
  assert.equal(parseCentralInput({ repo: REPO, pr: 12, depth: "light", head: "A".repeat(40) }).ok, false);
  assert.equal(parseCentralInput({ repo: REPO, pr: "12", depth: "deep", head: HEAD }).ok, true);
});

t("모든 조건이 맞고 이전 실행이 없으면 호출 가능(정상 1회)", () => {
  const r = run();
  assert.equal(r.call, true);
  assert.deepEqual(r.reasons, []);
  assert.equal(r.dedupeKey, `central:${REPO}#12@${HEAD}:light`);
});

// 정상 경로 1회 호출: 판정이 통과할 때만 transport 를 한 번 부른다(가짜 transport).
let calls = 0;
const fakeTransport = async () => {
  calls += 1;
  return { ok: true };
};
const guarded = async (over) => {
  const d = run(over);
  if (d.call) await fakeTransport();
  return d;
};
await guarded({});
await guarded({ facts: { ...okFacts, fork: true } });
await guarded({ priorRuns: ["success"] });
t("가짜 transport 는 정상 1건에서만 1회 불린다", () => {
  assert.equal(calls, 1);
});

// RPL-541 MAJOR-2 회귀: 실제 파일 경로가 차단되어야 한다(수정 전에는 통과했다).
const REAL_BLOCKED = [
  "gateway-app/src/main/kotlin/com/ranikunlabs/platform/gateway/filter/JwtVerifier.kt",
  "gateway-app/src/main/kotlin/com/ranikunlabs/platform/gateway/filter/JwtGlobalFilter.kt",
  "gateway-app/src/main/kotlin/com/ranikunlabs/platform/gateway/filter/FinanceReferenceJwtVerifier.kt",
  "gateway-app/src/main/kotlin/com/ranikunlabs/platform/gateway/filter/FinanceTrustedContextGatewayFilter.kt",
  "gateway-app/src/main/kotlin/com/ranikunlabs/platform/gateway/config/GatewayJwtKeyFactory.kt",
  "gateway-app/src/main/kotlin/com/ranikunlabs/platform/gateway/blacklist/RedisBlacklistService.kt",
  "platform-core/dev-ai-grant-cli/src/main/java/com/ranikunlabs/platform/devaigrant/RevokeExecutor.java",
  "platform-core/dev-ai-grant-cli/src/main/java/com/ranikunlabs/platform/devaigrant/DevAiRevokeCommand.java",
  ".github/scripts/check_g5_admin_trust.py",
  ".github/scripts/plan_destroy_gate.sh",
  ".github/scripts/render_bootstrap_policies.py",
  ".github/scripts/oidc_claim_diagnostics.py",
  ".github/actions/dev-terraform-plan/action.yml",
  "environments/dev/carelog/tests/contract.tftest.hcl",
  "environments/dev/carelog/.terraform.lock.hcl",
  "environments/dev/devai-alarms/main.tfvars",
  "db/init.sql",
  "certs/service.pem",
  "keys/signing.key",
  "infra/network.hcl",
  "docs/notes/readme.md.hcl",
];
for (const p of REAL_BLOCKED) {
  t(`회귀 차단: ${p}`, () => assert.equal(isCentralBlockedPath(p), true, p));
}
t("회귀: 세부 경로 없이 낱말만 있어도 차단(oidc·trust·session·grant·revoke·purge·policy·bootstrap)", () => {
  for (const p of ["a/oidc_x.txt", "a/trust.md", "a/session_store.ts", "a/grant.ts", "a/revoke.ts", "a/purge.ts", "a/policy.md", "a/bootstrap.sh", "a/jwk.json", "a/login.ts", "a/admin.ts", "a/blacklist.ts", "a/destroy.sh"]) {
    assert.equal(isCentralBlockedPath(p), true, p);
  }
});

// RPL-541 R2 설계 전환: 허용 목록(docs/ 의 .md, src/test/ 아래 파일)만 검수 가능. 지적된 실제 파일 전부 차단.
const R2_BLOCKED = [
  "scripts/dev_ai_account_erasure.py",
  "platform-core/document-hub/src/main/java/com/ranikunlabs/platform/documenthub/adapter/http/CurrentAccount.java",
  "scripts/dev-terraform",
  "scripts/dev-lambda-release/release.sh",
  "scripts/dev-lambda-release/rollback.sh",
  "scripts/dev-lambda-release/gate.sh",
  "scripts/dev-lambda-release/lib.sh",
  "scripts/dev_ai_restore_markers.py",
  "platform-core/app/src/lambda/java/com/ranikunlabs/platform/core/lambda/DocumentHubAccountCheckRoute.java",
  "platform-core/document-hub/src/main/java/com/ranikunlabs/platform/documenthub/adapter/http/AccountRejectedException.java",
  "platform-core/app/src/main/java/com/ranikunlabs/platform/executionunit/reclaim/ReclaimExecutionUnitConfiguration.java",
  "gateway-app/src/main/kotlin/com/ranikunlabs/platform/gateway/filter/JwtVerifier.kt",
  ".github/workflows/dev-lambda-release.yml",
  "modules/dev-lambda-release-policy/tests/invoke_guard.tftest.hcl",
  "docs/README",
  "docs/notes.md.txt",
  "src/main/kotlin/Feature.kt",
  "src/test/kotlin/x.kt/",
  "src/Test/x.kt",
  "Docs/x.md",
];
for (const p of R2_BLOCKED) t(`R2 차단(허용 목록 밖): ${p}`, () => assert.equal(isCentralBlockedPath(p), true, p));
const R2_ALLOWED = ["docs/guide/setup.md", "src/test/kotlin/FeatureTest.kt", "src/test/resources/fixture.json"];
for (const p of R2_ALLOWED) t(`R2 허용(정상 예): ${p}`, () => assert.equal(isCentralBlockedPath(p), false, p));
t("R2: 허용된 경로라도 단어 차단은 그대로 적용된다(src/test/ 의 인증 시험)", () => {
  assert.equal(isCentralBlockedPath("src/test/auth/LoginTest.kt"), true);
});
t("R2: 허용된 경로라도 기존 보호 판정은 그대로 적용된다", () => {
  assert.equal(isCentralBlockedPath("docs/contracts/x.md"), true);
});
t("R2: 허용 파일 판정은 목록 한 번으로 세 저장소 판정에 쓰인다(목록 검사 함수 존재)", () => {
  assert.equal(typeof isCentralAllowedPath, "function");
});

// RPL-541 R3: 시험 소스는 저장소 어느 깊이의 src/test/ 든 허용하되, 단어 차단·기존 보호 판정은 그대로 겹친다.
const NESTED_ALLOWED = [
  "gateway-app/src/test/java/com/ranikunlabs/platform/gateway/GatewayRuntimePropertiesTest.java",
  "gateway-app/src/test/kotlin/com/ranikunlabs/platform/gateway/ratelimit/RedisRateLimiterValkeyIntegrationTest.kt",
];
for (const p of NESTED_ALLOWED) t(`R3 허용(모듈 안 시험 소스): ${p}`, () => assert.equal(isCentralBlockedPath(p), false, p));
const NESTED_BLOCKED = [
  "gateway-app/src/test/kotlin/com/ranikunlabs/platform/gateway/filter/JwtVerifierCharacterizationTest.kt",
  "gateway-app/src/test/kotlin/com/ranikunlabs/platform/gateway/filter/FinanceReferenceJwtVerifierTest.kt",
  "gateway-app/src/test/kotlin/com/ranikunlabs/platform/gateway/blacklist/RedisBlacklistServiceCharacterizationTest.kt",
  "gateway-app/src/test/kotlin/com/ranikunlabs/platform/gateway/filter/AuthPublicRequestMatcherTest.kt",
  "gateway-app/src/test/kotlin/com/ranikunlabs/platform/gateway/filter/OAuthPublicRequestMatcherTest.kt",
  "gateway-app/src/test/kotlin/com/ranikunlabs/platform/gateway/filter/OAuthRateLimitFailureClosedFilterTest.kt",
];
for (const p of NESTED_BLOCKED) t(`R3 차단(인증·토큰 시험 파일): ${p}`, () => assert.equal(isCentralBlockedPath(p), true, p));
t("R3 차단: 시험 디렉터리 밖의 .. 조각이나 빈 조각은 허용 목록을 통과해도 막는다", () => {
  assert.equal(isCentralBlockedPath("gateway-app/src/test/../main/A.kt"), true);
  assert.equal(isCentralBlockedPath("gateway-app//src/test/a.kt"), true);
});

// RPL-541 MINOR-9: 단어 차단 보강(erasure·release·terraform 계열 문서와 시험)
const MINOR9_BLOCKED = [
  "docs/runbooks/dev-ai-account-erasure.md",
  "docs/runbooks/dev-ecs-release.md",
  "docs/dev-terraform-operator.md",
  "docs/dev-lambda-release.md",
  "docs/dev-release-pipeline.md",
];
for (const p of MINOR9_BLOCKED) t(`MINOR-9 차단(허용 목록 문서라도 단어 차단): ${p}`, () => assert.equal(isCentralBlockedPath(p), true, p));

// RPL-541 범위 확대: 깊이별 등급(light 는 기존 허용 목록, deep 은 막음·고위험·일반 3등급)
const DEEP_TABLE = [
  ["src/main/kotlin/App.kt", "일반"],
  ["docs/a.md", "일반"],
  ["src/test/x.kt", "일반"],
  ["config/app.yml", "일반"],
  ["Dockerfile", "일반"],
  ["scripts/run", "일반"],
  ["bin/tool", "일반"],
  ["scripts/run.mjs", "일반"],
  ["src/auth/Login.kt", "고위험"],
  [".github/workflows/ci.yml", "고위험"],
  ["infra/main.tf", "고위험"],
  ["db/V1__x.sql", "고위험"],
  ["logo.png", "막음"],
  ["config/.env", "막음"],
  ["keys/server.pem", "막음"],
  ["tools/run", "막음"],
  ["data/x.unknownext", "막음"],
  ["src/auth/data.xyz", "막음"],
  ["deploy/blob", "막음"],
  ["terraform/main.tf", "고위험"],
  [".github/workflows/x.yml", "고위험"],
];
for (const [p, tier] of DEEP_TABLE) {
  t(`deep 등급 ${tier}: ${p}`, () => {
    const c = classifyCentralPath(p, "deep");
    assert.equal(c.tier, tier, p);
    assert.equal(c.allowed, tier !== "막음", p);
  });
}
t("deep 대소문자 변형: 고위험 판정은 대소문자 무시", () => assert.equal(classifyCentralPath("src/AUTH/x.kt", "deep").tier, "고위험"));
t("deep 대소문자 변형: 확장자는 대소문자 무시해 일반", () => assert.equal(classifyCentralPath("src/main/A.KT", "deep").tier, "일반"));
t("light 는 일반 코드 차단(기존 허용 목록)", () => {
  assert.equal(classifyCentralPath("src/main/kotlin/App.kt", "light").allowed, false);
  assert.equal(classifyCentralPath("scripts/run.mjs", "light").allowed, false);
  assert.equal(classifyCentralPath("docs/a.md", "light").allowed, true);
});
t("deep 경로 우회(.., 역슬래시, 절대 경로)는 막음", () => {
  for (const p of ["src/../secret.kt", "src\\x.kt", "/etc/x.kt", "a//b.kt"]) assert.equal(classifyCentralPath(p, "deep").allowed, false, p);
});
t("이름 변경의 옛 경로가 막힘이면 전체가 막힘", () => {
  const j = judgeCentralPaths(["docs/x.md", "config/.env"], "deep");
  assert.equal(j.ok, false);
  assert.ok(j.reasons[0].includes("막음"));
});
t("deep 고위험은 허용되고 고위험 목록으로 표시", () => {
  const j = judgeCentralPaths(["src/auth/Login.kt", "docs/a.md"], "deep");
  assert.equal(j.ok, true);
  assert.deepEqual(j.high_risk, ["src/auth/Login.kt"]);
});
t("막힘 사유는 등급과 파일 경로 최대 3개", () => {
  const j = judgeCentralPaths(["a.png", "b.png", "c.png", "d.png"], "deep");
  assert.equal(j.ok, false);
  assert.ok(j.reasons[0].includes("막음"));
  assert.equal((j.reasons[0].match(/막음 /g) ?? []).length, 3);
  assert.equal(j.reasons[0].includes("d.png"), false);
});
t("deep 결정: 고위험 파일 수가 결정 객체에 남는다", () => {
  const r = decideCentralRun({ repo: REPO, pr: 12, depth: "deep", head: HEAD, facts: okFacts, paths: ["src/auth/Login.kt", "docs/a.md"], priorRuns: [] });
  assert.equal(r.call, true);
  assert.equal(r.highRisk.length, 1);
});
t("deep 비공개 파일은 막음(호출 0회)", () => {
  const r = decideCentralRun({ repo: REPO, pr: 12, depth: "deep", head: HEAD, facts: okFacts, paths: ["src/main/a.kt", "config/credentials.json"], priorRuns: [] });
  assert.equal(r.call, false);
});

// RPL-541 외부 검수 #921 MINOR: 보호 판정 실패는 light·deep 모두 막음(고위험 허용으로 새지 않는다)
{
  const okPolicy = () => ({ delta: {} });
  const throwing = () => {
    throw new Error("판정 실패(시험)");
  };
  const nonBool = () => "yes";
  const cases = [
    ["판정 예외", { judge: throwing, loadPolicy: okPolicy }],
    ["boolean 아닌 결과", { judge: nonBool, loadPolicy: okPolicy }],
    ["정책 로드 예외", { judge: () => true, loadPolicy: throwing }],
    ["정책 없음(null)", { judge: () => true, loadPolicy: () => null }],
  ];
  for (const [name, deps] of cases) {
    t(`보호 판정 실패 막음(light): ${name}`, () => assert.equal(classifyCentralPath("docs/a.md", "light", deps).allowed, false));
    t(`보호 판정 실패 막음(deep): ${name}`, () => {
      const c = classifyCentralPath("src/main/App.kt", "deep", deps);
      assert.equal(c.allowed, false);
      assert.equal(c.tier, "막음");
    });
  }
  t("보호 판정이 정상 true 면 deep 은 고위험(허용 표시)", () => {
    const c = classifyCentralPath("src/main/App.kt", "deep", { judge: () => true, loadPolicy: okPolicy });
    assert.equal(c.tier, "고위험");
  });
  t("정상 정책 로드에서 deep 일반 코드는 일반", () => assert.equal(classifyCentralPath("src/main/App.kt", "deep").tier, "일반"));
}

// RPL-541 텍스트 형식 보완(deep): 새로 허용한 텍스트 형식과 계속 막는 형식.
t("deep 텍스트 보완: mts·cts·jsonc·sha256·VERSION·.nvmrc 등은 일반, svg·.env.example·이미지는 계속 막는다", () => {
  for (const p of ["src/a.mts", "src/b.cts", "tsconfig.jsonc", "MANIFEST.sha256", "VERSION", ".nvmrc", ".node-version", ".prettierignore", "src/main/resources/META-INF/spring.factories"]) {
    assert.deepEqual(classifyCentralPath(p, "deep").tier, "일반", p);
  }
  for (const p of ["assets/logo.svg", "config/.env.example", "img/a.png", "fonts/a.woff2"]) {
    assert.equal(classifyCentralPath(p, "deep").allowed, false, p);
  }
});

const PR = 12;

// RPL-541 중앙 DELTA: 기준점 줄 생성·찾기·후보 고르기(순수 함수).
const BHEAD = "b".repeat(40);
const BMB = "c".repeat(40);
const goodResult = (over = {}) => ({
  status: "COMPLETED",
  verdict: "MERGE_READY",
  repo: REPO,
  pr: PR,
  head_sha: BHEAD,
  scope: { kind: "FULL", merge_base: BMB },
  prompt_version: "auto-review-prompt-v4",
  coverage: { checked: 9, not_applicable: 0, not_checked: 0, items: Array.from({ length: 9 }, (_, i) => ({ item: `i${i}`, status: "CHECKED" })) },
  ...over,
});
const BLINE = `auto-review-central-baseline: v1 repo=${REPO} pr=${PR} head=${BHEAD} depth=deep merge_base=${BMB} prompt=auto-review-prompt-v4`;
const lineOf = (r, depth = "deep") => centralBaselineLine({ result: r, repo: REPO, pr: PR, head: BHEAD, depth, promptVersion: "auto-review-prompt-v4" });
const expectB = { repo: REPO, pr: PR, head: BHEAD, depth: "deep", promptVersion: "auto-review-prompt-v4" };

t("기준점 줄: 적격 결과만 정확한 형식으로 만들고, 부적격은 null(INCONCLUSIVE·BLOCKED·합류점 없음·확인 범위 불량)", () => {
  assert.equal(lineOf(goodResult()), BLINE);
  assert.equal(lineOf(goodResult({ verdict: "CHANGES_REQUIRED" })), BLINE);
  assert.equal(lineOf(goodResult({ status: "INCONCLUSIVE" })), null);
  assert.equal(lineOf(goodResult({ status: "BLOCKED", verdict: null })), null);
  assert.equal(lineOf(goodResult({ verdict: "BLOCKED" })), null);
  assert.equal(lineOf(goodResult({ scope: { kind: "FULL", merge_base: "UNKNOWN" } })), null);
  assert.equal(lineOf(goodResult({ prompt_version: "auto-review-prompt-v3" })), null);
  assert.equal(lineOf(goodResult({ coverage: { checked: 8, not_applicable: 0, not_checked: 1, items: Array(9).fill({}) } })), null);
  assert.equal(lineOf(goodResult({ coverage: { checked: 0, not_applicable: 9, not_checked: 0, items: Array(9).fill({}) } })), null);
  assert.equal(lineOf(goodResult({ head_sha: "d".repeat(40) })), null);
  assert.equal(lineOf(goodResult(), "deep"), BLINE);
  assert.equal(centralBaselineLine({ result: goodResult(), repo: REPO, pr: PR, head: BHEAD, depth: "light", promptVersion: "auto-review-prompt-v4" }).includes("depth=light"), true);
  assert.equal(/claude|모델/i.test(BLINE), false);
});

t("기준점 찾기: 정확히 1개 줄만 인정, 타임스탬프 허용, [검수] 접두어 위조·2개·형식 불일치는 무시", () => {
  assert.equal(findCentralBaseline(`2026-12-31T00:00:00.1234567Z ${BLINE}\n`, expectB), BMB);
  assert.equal(findCentralBaseline(`${BLINE}\r\nother\r\n`, expectB), BMB);
  assert.equal(findCentralBaseline(`[검수] ${BLINE}`, expectB), null);
  assert.equal(findCentralBaseline(`2026-12-31T00:00:00.1Z [검수] ${BLINE}`, expectB), null);
  assert.equal(findCentralBaseline(`${BLINE}\n${BLINE}`, expectB), null);
  assert.equal(findCentralBaseline(BLINE, { ...expectB, head: "d".repeat(40) }), null);
  assert.equal(findCentralBaseline(BLINE, { ...expectB, depth: "light" }), null);
  assert.equal(findCentralBaseline(BLINE, { ...expectB, promptVersion: "auto-review-prompt-v5" }), null);
  assert.equal(findCentralBaseline(`x${BLINE}`, expectB), null);
  assert.equal(findCentralBaseline(null, expectB), null);
});

t("기준점 후보: 같은 저장소·PR·깊이, 다른 HEAD, 작은 실행 번호, success, dev 만, 최신순 최대 5개", () => {
  const T = (id, over = {}) => ({ id, display_title: `central:${REPO}#${PR}@${BHEAD}:deep`, conclusion: "success", head_branch: "dev", ...over });
  const runs = [
    T(100), // 현재 HEAD 와 같음 → 제외
    { ...T(90), display_title: `central:${REPO}#${PR}@${"e".repeat(40)}:deep` },
    { ...T(91), display_title: `central:${REPO}#${PR}@${"e".repeat(40)}:light` }, // 깊이 다름
    { ...T(92), display_title: `central:${REPO}#${PR + 1}@${"e".repeat(40)}:deep` }, // PR 다름
    { ...T(93, { conclusion: "failure" }) },
    { ...T(94, { head_branch: "main" }) },
    { ...T(200), display_title: `central:${REPO}#${PR}@${"e".repeat(40)}:deep` }, // 현재보다 큰 번호
  ].map((r, i) => (i === 1 ? { ...r, id: 95 } : r));
  const cands = centralBaselineCandidates(runs, { repo: REPO, pr: PR, head: BHEAD, depth: "deep", currentRunId: 150 });
  assert.deepEqual(cands, [{ id: 95, head: "e".repeat(40) }]);
  const many = Array.from({ length: 8 }, (_, i) => ({ id: 10 + i, display_title: `central:${REPO}#${PR}@${"e".repeat(40)}:deep`, conclusion: "success", head_branch: "dev" }));
  assert.equal(centralBaselineCandidates(many, { repo: REPO, pr: PR, head: BHEAD, depth: "deep", currentRunId: 150 }).length, 5);
  assert.equal(centralBaselineCandidates(many, { repo: REPO, pr: PR, head: BHEAD, depth: "deep", currentRunId: 150 })[0].id, 17);
});
console.log(`OK ${passed} checks`);
