#!/usr/bin/env node
// RPL-674(DEC-223): (A) 일반 안내서·일반 시험 파일은 이름의 단어만으로 Owner 확인이 되지 않는다.
// (B) 등록 저장소의 로그인·인증 코드 PR 은 같은 HEAD 의 보안 검수와 체크 통과로 dev 에 AI 병합할 수 있다. 그 밖은 지금처럼 Owner 확인이다.
// 네트워크·시각에 의존하지 않는다(정책 파일만 읽는다).
import assert from "node:assert/strict";
import * as MB from "./lib/merge-boundary.mjs";
import { finishPr } from "./pr-finish.mjs";

const FE = "ranikun-labs/oh-my-ai-fe";
const PS = "ranikun-labs/platform-services";
const HEAD = "a".repeat(40);
const BASE = "b".repeat(40);
const policy = MB.loadDeltaPolicy(MB.DEFAULT_POLICY_PATH, { trust: "file" });
const bp = MB.loadBranchPolicy(MB.DEFAULT_POLICY_PATH, { trust: "file" });
// platform-services 는 등록된 에픽의 이력 사실도 있어야 판정된다. "들어 있지 않음"으로 준다.
const NO_EPIC = Object.fromEntries(MB.ownerConfirmEpics(PS, bp).map((e) => [e, { state: "read", contains: false, complete: true }]));
const failures = [];
const check = (name, fn) => {
  try { fn(); console.log(`ok - ${name}`); } catch (e) { failures.push(name); console.log(`FAIL - ${name}: ${e.message}`); }
};
const withDelta = (patch) => ({ delta: { ...structuredClone(policy.delta), ...patch } });
const runs = (...conclusions) => ({ total_count: conclusions.length, check_runs: conclusions.map((c, i) => ({ name: `c${i}`, status: c === null ? "in_progress" : "completed", conclusion: c })) });
const GREEN = runs("success", "skipped");
const comment = (over = {}, author_association = "MEMBER") => {
  const f = { Review: "MERGE_READY", HEAD, Writer: "w", Reviewer: "r", Scope: "security", ...over };
  return { author_association, body: Object.entries(f).filter(([, v]) => v !== null).map(([k, v]) => `${k}: ${v}`).join("\n") };
};
const verify = ({ repo = FE, files, base = "dev", facts = {}, comments = [comment()], checks = GREEN, pol = policy, ...o }) => MB.verifyMergeBoundary({
  repo, pr: 1, sha: HEAD, base, baseSha: BASE, branchPolicy: bp, policy: pol, cwd: "/nonexistent",
  facts: { state: "open", headSha: HEAD, baseRef: base, baseSha: BASE, baseRepo: repo, headRepo: repo, headRef: "feat/RPL-1-login", prAuthor: "x", files, epicHistory: NO_EPIC, ...facts },
  listComments: () => comments, listChecks: () => checks, ...o,
});
const LOGIN = ["src/lib/devai-auth/client.ts", "src/pages/beta/LoginPage.tsx"];
const ownerConfirm = (name, o, re) => check(`Owner 확인 유지: ${name}`, () => {
  const v = verify({ files: LOGIN, ...o });
  assert.equal(v.ok, false);
  assert.equal(v.code, MB.OWNER_CONFIRM_CODE, v.message);
  if (re) assert.match(v.message, re);
});

// A. 이름 단어 예외
const EXEMPT = [
  "docs/runbooks/dev-ai-auth-config.md", "docs/runbooks/identity-migration-v4-v6.md", "docs/guides/oauth-setup.md",
  "e2e/auth-ui.spec.ts", "src/constants/devai-auth.test.ts",
  "platform-core/identity/src/test/java/com/x/AuthServiceImplTest.java", "gateway-app/src/test/kotlin/com/x/OAuthRedisDownHttpIntegrationTest.kt",
];
const KEPT = [
  // 계약·정책·결정·보안·검증 장치
  "docs/contracts/backend-service-foundation/platform-v2-auth-contract.md", "docs/adr/0003-auth.md", "docs/runbooks/adr/auth.md", "docs/decision-log-auth.md",
  "docs/runbooks/auth-policy.md", "docs/runbooks/governance/auth.md", "docs/runbooks/security-auth.md", "docs/runbooks/decisions/auth.md",
  "src/lib/auth-merge-guard.test.ts", "e2e/oauth-security.spec.ts", "scripts/test-auth-dev-merge.mjs",
  // 시험 폴더 안의 SQL·비밀값·자바 마이그레이션·설정
  "platform-core/identity/src/test/resources/db/migration/V1__auth.sql", "platform-core/identity/src/test/java/db/migration/V1__AuthTest.java",
  "e2e/fixtures/auth-secret.json", "e2e/secrets/auth.spec.ts", "src/test/resources/auth.pem", "e2e/auth.env",
  // 제품 코드, 비밀값 시험, 병합·경계 검증 장치, 자모가 분리된(NFD) 이름
  "src/main/java/com/x/PermissionTest.java", "a/src/main/kotlin/x/AuthTest.kt", "src/x/AuthTest.java", "a/src/test/kotlin/x/SdkSecretNonExposureTest.kt", "src/lib/secret-leak.test.ts",
  "e2e/auth-gate.spec.ts", "src/lib/auth-boundary.test.ts", "docs/runbooks/auth-merge.md", `docs/runbooks/auth-${"정책".normalize("NFD")}.md`,
  // 모양이 다르거나 벗어난 경로
  "docs/runbooks/auth.sh", "docs/runbooks/../contracts/auth.md", "/docs/runbooks/auth.md", "docs/runbooks//auth.md", "docs\\runbooks\\auth.md", "docs/runbooks/./auth.md",
  "src/lib/devai-auth/client.ts", ".github/workflows/auth.test.mjs", "hooks/auth.test.mjs", "scripts/ci/auth.md",
];
check("A: 일반 안내서·시험 파일은 이름만으로 Owner 확인이 아니다", () => EXEMPT.forEach((f) => assert.equal(MB.isOwnerConfirmPath(f, policy), false, f)));
check("A: 계약·결정·보안·검증 장치·SQL·비밀값·벗어난 경로는 계속 Owner 확인이다", () => [...KEPT, "docs/auth.md", "server/test/oauth-live.test.mjs"].forEach((f) => assert.equal(MB.isOwnerConfirmPath(f, policy), true, f)));
check("A: 정책 키가 없거나 깨지면 예외 없음", () => {
  const g = ["**"];
  for (const bad of [undefined, null, [], "x", {}, { guide_globs: g }, { test_globs: g }, { guide_globs: g, test_globs: [1] }, { guide_globs: "docs/**", test_globs: g }, { guide_globs: g, test_globs: g, extra: 1 }]) {
    for (const f of EXEMPT) assert.equal(MB.isOwnerConfirmPath(f, withDelta({ owner_confirm_name_exceptions: bad })), true, `${JSON.stringify(bad)} ${f}`);
  }
});
check("A: 글롭을 넓게 잡아도 코드가 확장자·신뢰 루트·경계 목록을 지킨다", () => {
  const wide = withDelta({ owner_confirm_name_exceptions: { guide_globs: ["**"], test_globs: ["**"] } });
  for (const f of [...KEPT, "config/review-policy.json", "scripts/lib/merge-boundary.mjs", "scripts/lib/jira-tracking-guard.mjs", "server/oauth/handler.mjs", "instructions/auth.md", "skills/senior/auth.md"]) assert.equal(MB.isOwnerConfirmPath(f, wide), true, f);
});
check("A: 안내서만 바뀐 PR 은 체크·검수 기록 0건으로 통과(platform-services 249 와 같은 모양)", () => {
  const v = verify({ repo: PS, files: ["docs/runbooks/dev-ai-auth-config.md"], comments: [], checks: runs() });
  assert.equal(v.ok, true, v.message);
});
check("A: 시험 파일 예외를 쓴 PR 은 advisory 여도 같은 HEAD 의 MERGE_READY 가 있어야 한다", () => {
  const files = ["gateway-app/src/test/kotlin/com/x/AuthPublicRequestMatcherTest.kt"];
  for (const comments of [[], [comment({ HEAD: BASE })], [comment({ Review: "CHANGES_REQUIRED" })], [comment({}, "NONE")]]) {
    const v = verify({ repo: PS, files, comments });
    assert.equal(v.ok, false);
    assert.match(v.message, /시험 파일/);
  }
  const ok = verify({ repo: PS, files, comments: [comment({ Scope: null })] });
  assert.equal(ok.ok, true, ok.message);
});
check("A: 안내서와 인증 코드가 섞이면 Owner 확인", () => {
  const v = verify({ repo: PS, files: ["docs/runbooks/dev-ai-auth-config.md", "platform-core/identity/src/main/java/x/AuthService.java"] });
  assert.equal(v.code, MB.OWNER_CONFIRM_CODE);
});

// B. 등록 저장소의 로그인 코드
check("B: 등록 저장소의 로그인 코드 PR 은 보안 검수와 체크 통과로 병합 가능", () => {
  const v = verify({ files: LOGIN });
  assert.equal(v.ok, true, v.message);
  assert.equal(v.mergeMethod, "rebase");
  assert.equal(v.authDevMerge, true);
});
check("B: 코드·시험·스타일·화면 뼈대·안내서가 섞인 정상 로그인 PR 은 계속 통과한다", () => {
  const v = verify({ files: [...LOGIN, "src/lib/devai-auth/client.test.ts", "src/pages/beta/OAuthPages.tsx", "e2e/auth-ui.spec.ts", "src/styles/auth-frame.css", "src/styles/globals.css", "src/app/AppRouter.tsx", "src/constants/routes.ts", "src/i18n/messages/ko.ts", "docs/runbooks/dev-ai-auth-config.md"] });
  assert.equal(v.ok, true, v.message);
  assert.equal(v.authDevMerge, true);
});
check("B: isOwnerConfirmPath 는 로그인 코드에 계속 true 다", () => assert.equal(MB.isOwnerConfirmPath(LOGIN[0], policy), true));
check("B: 등록된 저장소는 oh-my-ai-fe 하나다", () => assert.deepEqual(policy.delta.auth_dev_merge.map((e) => e.repo), [FE]));
for (const base of ["main", "release", "epic/RPL-1-x"]) check(`B: ${base} 대상은 거부`, () => assert.equal(verify({ files: LOGIN, base }).ok, false));
check("B: dev 가 아닌 통합 브랜치(oh-my-ai 의 master)는 등록돼 있어도 Owner 확인", () => {
  const pol = withDelta({ auth_dev_merge: [{ ...policy.delta.auth_dev_merge[0], repo: MB.HARNESS_REPO }] });
  assert.equal(verify({ repo: MB.HARNESS_REPO, files: LOGIN, pol }).ok, true);
  assert.equal(verify({ repo: MB.HARNESS_REPO, files: LOGIN, pol, base: "master" }).code, MB.OWNER_CONFIRM_CODE);
});
for (const repo of [PS, MB.HARNESS_REPO, "ranikun-labs/carelog-be"]) ownerConfirm(`등록 안 된 저장소 ${repo}`, { repo });
const entry = policy.delta.auth_dev_merge?.[0] ?? {};
const { dev_auto_publish: _omit, ...noFlag } = entry;
for (const [name, list] of Object.entries({
  "dev_auto_publish true": [{ ...entry, dev_auto_publish: true }], "dev_auto_publish 누락": [noFlag], "dev_auto_publish 문자열": [{ ...entry, dev_auto_publish: "false" }], "dev_auto_publish null": [{ ...entry, dev_auto_publish: null }],
  "키 없음": undefined, "키가 객체": { 0: entry }, "basis 빈 값": [{ ...entry, basis: " " }], "path_globs 빈 배열": [{ ...entry, path_globs: [] }], "companion_globs 누락": [(({ companion_globs: _c, ...r }) => r)(entry)], "companion_globs 가 와일드카드로 시작": [{ ...entry, companion_globs: ["**"] }], "path_globs 문자열": [{ ...entry, path_globs: "src/**" }],
  "모르는 키": [{ ...entry, extra: 1 }], "다른 항목이 깨짐": [entry, { repo: PS }], "같은 저장소 두 번": [entry, entry], "와일드카드로 시작하는 글롭": [{ ...entry, path_globs: ["**"] }],
})) ownerConfirm(`정책 ${name}`, { pol: withDelta({ auth_dev_merge: list }) });
for (const f of [
  "config/review-policy.json", ".github/workflows/pr-verify.yml", "scripts/ci/x.mjs", "docs/contracts/dev-ai-v0.1-integration-spec.md", "docs/contracts/auth-contract.md", "docs/adr/0001.md", "docs/decision-log.md", "AGENTS.md", "CLAUDE.md",
  "src/constants/consent-permissions.ts", "src/lib/db/migration/v1.ts", "src/lib/secret-store.ts", ".env.example", "src/lib/key.pem", "wrangler.jsonc",
  "src/lib/payment/client.ts", "src/pages/billing/Page.tsx", "src/pages/admin/AuthAdminPage.tsx", "src/lib/devai-auth/roles.ts", "src/lib/devai-auth/authorization.ts", "src/lib/beta-api/authz.ts", "src/lib/devai-auth/userRole.ts",
  "scripts/deploy-build.mjs", "scripts/legal-hash.mjs", "package.json", "pnpm-lock.yaml", "vite.config.ts", "index.html", ".github/CODEOWNERS", "docs/deploy/cloudflare.md", "docs/nav-map.md",
  "src/lib/devai-auth/acl.ts", "src/lib/devai-auth/userAcl.ts", "src/lib/devai-auth/ACLProvider.tsx", "src/lib/devai-auth/iam.ts", "src/lib/devai-auth/access-control.ts", "src/lib/devai-auth/accessControl.ts",
  "src/lib/devai-auth/credentials.json", "src/lib/devai-auth/credentials.ts", "src/lib/devai-auth/api-key.ts", "src/lib/devai-auth/apiKey.ts", "src/lib/devai-auth/privateKey.ts", "src/lib/beta-api/charge.ts",
  "src/lib/devai-auth/data.json", "src/lib/devai-auth/x.config.ts", "src/lib/devai-auth/x.d.ts", "src/pages/beta/x.html", "src/constants/__fixtures__/legal-hub-off.json", "src/constants/signup-open.ts", "src/constants/terms.ts",
  "src/components/beta/LegalDocumentView.tsx", "src/prerender/manifest.ts", "src/test/setup.ts", "src/main.tsx", "src/lib/document-hub/mock.ts",
  "server/auth/session.ts", "src/lib/other/auth.ts", "src/lib/devai-auth/../../x.ts", "src/lib/devai-auth/a\\tb.ts",
]) ownerConfirm(`섞인 파일 ${f}`, { files: [...LOGIN, f] });
check("B: 이전 이름만 위험한 rename 도 Owner 확인(파일 목록 텍스트부터)", () => {
  const files = MB.parsePrFileRecords("src/lib/devai-auth/a.ts\tsrc/lib/permission/a.ts\t\trenamed\n", 1);
  assert.equal(verify({ files }).code, MB.OWNER_CONFIRM_CODE);
});
ownerConfirm("보안 표시 없음", { comments: [comment({ Scope: null })] }, /Scope: security/);
ownerConfirm("보안 표시 값이 다름", { comments: [comment({ Scope: "general, security 제외" })] }, /Scope: security/);
ownerConfirm("보안 기록 뒤에 표시 없는 최신 기록", { comments: [comment(), comment({ Scope: null })] }, /Scope: security/);
const NO_SCOPE = comment({ Scope: null }).body;
const raw = (body) => ({ comments: [{ author_association: "MEMBER", body }] });
ownerConfirm("빈 줄 뒤의 Scope 예시", raw(`${NO_SCOPE}\nFindings: 없음\n\nScope: security`), /Scope: security/);
ownerConfirm("코드 블록 안의 Scope 예시", raw(`${NO_SCOPE}\n\`\`\`\nScope: security\n\`\`\``), /Scope: security/);
ownerConfirm("설명 문장 뒤의 Scope 예시", raw(`${NO_SCOPE}\n아래 줄을 넣으면 됩니다\nScope: security`), /Scope: security/);
ownerConfirm("기록 앞의 Scope 예시", raw(`Scope: security\n\n${NO_SCOPE}`), /Scope: security/);
check("B: 기록 묶음 안이면 Findings 뒤나 CRLF 여도 Scope 를 읽는다", () => {
  for (const body of [`${NO_SCOPE}\nFindings: 없음\nScope: security`, comment().body.replaceAll("\n", "\r\n")]) assert.equal(verify({ files: LOGIN, ...raw(body) }).ok, true, body);
});
ownerConfirm("검수 기록 없음", { comments: [] });
ownerConfirm("다른 HEAD 의 기록", { comments: [comment({ HEAD: BASE })] });
ownerConfirm("보안 표시가 다른 HEAD 기록에만 있음", { comments: [comment({ HEAD: BASE }), comment({ Scope: null })] }, /Scope: security/);
ownerConfirm("Writer 와 Reviewer 가 같음", { comments: [comment({ Reviewer: "W" })] });
ownerConfirm("CHANGES_REQUIRED", { comments: [comment({ Review: "CHANGES_REQUIRED" })] });
ownerConfirm("신뢰하지 않는 작성자", { comments: [comment({}, "NONE")] });
ownerConfirm("코멘트 읽기 실패", { listComments: () => { throw new Error("x"); } });
for (const [name, checks] of Object.entries({ "0건": runs(), 실패: runs("success", "failure"), 취소: runs("cancelled"), "진행 중": runs("success", null), "건너뜀뿐": runs("skipped"), 잘림: { ...GREEN, total_count: 101 }, "읽기 실패": null })) ownerConfirm(`체크 ${name}`, { checks });
ownerConfirm("파일 목록이 상한에 닿음(잘림)", { files: Array.from({ length: 3000 }, (_, i) => `src/lib/devai-auth/${i}.ts`) });
check("B: 파일 목록을 못 읽으면 거부", () => { for (const files of [undefined, null]) assert.equal(verify({ facts: { files } }).ok, false); });
for (const [name, facts] of Object.entries({ 포크: { headRepo: "other/x" }, "head 저장소 모름": { headRepo: null }, "main 에서 온 동기화": { headRef: "main" }, "닫힌 PR": { state: "closed" }, "head 이름 모름": { headRef: null } })) ownerConfirm(name, { facts });
check("B: 정책의 병합 방식이 rebase 가 아니면 통과하지 않는다", () => assert.equal(verify({ files: LOGIN, branchPolicy: { ...bp, mergeMethod: "merge" } }).ok, false));

// pr-finish: 체크는 pr-finish 가 기다려 확인하지만, 인증 PR 은 성공한 체크 런이 1개 이상이어야 한다.
check("pr-finish: checksByCaller 여도 검수·보안 표시를 요구하고 표식을 돌려준다", () => {
  assert.equal(verify({ files: LOGIN, checksByCaller: true, checks: null }).authDevMerge, true);
  assert.equal(verify({ files: LOGIN, checksByCaller: true, comments: [comment({ Scope: null })] }).code, MB.OWNER_CONFIRM_CODE);
});
const finish = async (checkRuns, statuses, authDevMerge) => {
  let puts = 0;
  const gh = (args) => {
    if (args.includes("PUT")) { puts++; return JSON.stringify({ merged: true, sha: BASE }); }
    const p = args[1];
    if (p.includes("/check-runs")) return JSON.stringify(checkRuns);
    if (p.endsWith("/status")) return JSON.stringify({ state: "success", statuses });
    return JSON.stringify({ state: "open", mergeable: true, head: { sha: HEAD }, base: { ref: "dev", sha: BASE } });
  };
  const r = await finishPr({ repo: FE, pr: 1, sha: HEAD, timeoutMin: 1, intervalSec: 1 }, { gh, sleep: async () => {}, branchPolicy: bp, verifyBoundary: () => ({ ok: true, mergeMethod: "rebase", authDevMerge }) });
  return { merged: r.merged, reason: r.stopped_reason, puts };
};
const status = [{ context: "ext", state: "success" }];
const cases = [
  ["인증 PR, 체크 런 성공", GREEN, [], true, { merged: true, reason: null, puts: 1 }],
  ["인증 PR, commit status 만 있음", runs(), status, true, { merged: false, reason: "check_failed", puts: 0 }],
  ["인증 PR, 건너뜀뿐", runs("skipped"), [], true, { merged: false, reason: "check_failed", puts: 0 }],
  ["일반 PR, commit status 만 있음(지금과 같음)", runs(), status, undefined, { merged: true, reason: null, puts: 1 }],
];
for (const [name, raw, st, auth, want] of cases) {
  const got = await finish(raw, st, auth);
  check(`pr-finish: ${name}`, () => assert.deepEqual(got, want));
}

if (failures.length > 0) {
  console.error(`실패 ${failures.length}건: ${failures.join(" | ")}`);
  process.exit(1);
}
console.log("모두 통과");
