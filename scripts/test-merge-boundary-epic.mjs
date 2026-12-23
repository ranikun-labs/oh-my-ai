#!/usr/bin/env node
// RPL-629: 에픽 브랜치 병합 정책 테스트.
// - 작업 브랜치 → 에픽: 같은 HEAD 의 검수 기록 + 체크 통과면 Owner 확인 없이 통과한다.
// - 에픽 → dev: 하위 PR 의 기록을 쓰지 않고, 누적된 전체 파일로 보호 대상을 다시 판정한다.
// - 등록되지 않은 저장소·브랜치, 형식이 다른 이름, 깨진 정책, 비상 기준은 모두 닫힌다.
// 네트워크에 닿지 않는다. 판정 사실은 주입하고, 읽기 경로는 gh 대역으로 지난다.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import * as boundary from "./lib/merge-boundary.mjs";
import { evaluateMergeBoundaryGuard } from "./lib/merge-boundary-guard.mjs";
import { finishPr } from "./pr-finish.mjs";

const { DEFAULT_POLICY_PATH, FAILSAFE_INTEGRATION_BASES, loadBranchPolicy, loadDeltaPolicy, prMergeFacts, prefetchMergeFacts, verifyMergeBoundary } = boundary;
const SVC = "ranikun-labs/platform-services";
const INFRA = "ranikun-labs/platform-infra";
const HARNESS = "ranikun-labs/oh-my-ai";
const EPIC = "epic/RPL-700-sample-work";
const EPIC559 = "epic/RPL-559-identity-dynamodb";
const PR = 77;
const HEAD = "a".repeat(40);
const OLD = "9".repeat(40);
const BASE_SHA = "b".repeat(40);
const DEV_SHA = "c".repeat(40);
const DOC = "docs/context/x.md";
const CODE = "services/ledger/src/main/java/Ledger.java";
const PROTECTED = ".github/workflows/ci.yml";

const file = loadBranchPolicy(DEFAULT_POLICY_PATH, { trust: "file" });
const policy = loadDeltaPolicy(DEFAULT_POLICY_PATH, { trust: "file" });
const rec = (over = {}) => {
  const f = { Review: "MERGE_READY", HEAD, Writer: "w-1", Reviewer: "r-1", by: "MEMBER", ...over };
  return { author_association: f.by, body: `Review: ${f.Review}\nHEAD: ${f.HEAD}\nWriter: ${f.Writer}\nReviewer: ${f.Reviewer}` };
};
const run = (status, conclusion) => ({ total_count: 1, check_runs: [{ name: "ci", status, conclusion }] });
const GREEN = run("completed", "success");
const RED = run("completed", "failure");
const PENDING = run("in_progress", null);
const NONE = { total_count: 0, check_runs: [] };
const SYNC = { headInSource: "diverged", parentCount: 2, firstInEpic: "identical", secondInSource: "behind" };
const NOT_SYNC = { headInSource: "diverged", parentCount: 1 };
const history = (contains, complete = true) => ({ [EPIC559]: { state: "read", contains, complete } });

// 가드 판정 한 번. 기본값은 "기능 브랜치 → 등록된 에픽, 검수·체크 통과".
function guard(o = {}) {
  const repo = o.repo ?? SVC;
  const method = o.method ?? "rebase";
  const command = o.command ?? `gh api -X PUT repos/${repo}/pulls/${PR}/merge -f merge_method=${method} -f sha=${o.sha ?? HEAD}`;
  const facts = {
    state: "open", title: "RPL-629 시험", prAuthor: "w", headSha: HEAD, baseSha: BASE_SHA, headRepo: repo, baseRepo: repo, mergeable: true, mergeableState: "clean",
    headRef: o.head ?? "feat/RPL-700-x", baseRef: o.base ?? EPIC, files: o.files ?? [CODE], epicSync: o.epicSync === undefined ? NOT_SYNC : o.epicSync, epicHistory: o.history === undefined ? history(false) : o.history, ...o.facts,
  };
  const input = { tool_name: "Bash", tool_input: { command }, cwd: "/nonexistent", permission_mode: "default", ...o.input };
  if (o.noMode) delete input.permission_mode;
  const out = evaluateMergeBoundaryGuard(input, {}, {
    branchPolicy: o.bp ?? file, delta: policy.delta, prFacts: () => facts, listReviews: () => [],
    listComments: () => o.comments ?? [rec()],
    listChecks: () => { if (o.checks === "error") throw new Error("network"); return o.checks ?? GREEN; },
  });
  return { d: out === null ? "pass" : out.hookSpecificOutput.permissionDecision, why: out?.hookSpecificOutput?.permissionDecisionReason ?? "" };
}

let n = 0;
const failures = [];
// 한 사례가 실패해도 끝까지 돌려 수정 전/후를 비교할 수 있게 한다.
const check = async (name, fn) => {
  try { await fn(); n++; console.log(`ok - ${name}`); } catch (e) { failures.push(name); console.log(`not ok - ${name}: ${String(e.message).split("\n")[0]}`); }
};
const expect = (o, d, re) => {
  const r = guard(o);
  assert.equal(r.d, d, r.why || "통과함");
  if (re) assert.match(r.why, re);
  return r;
};

// ── 1. 작업 브랜치 → 에픽 ─────────────────────────────────────────
await check("feat → 에픽: 허용", () => expect({}, "pass"));
await check("fix → 에픽: 허용", () => expect({ head: "fix/RPL-700-y" }, "pass"));
await check("문서 → 에픽: 허용", () => expect({ head: "docs/RPL-700-z", files: [DOC], repo: "ranikun-labs/harness-foundation-docs" }, "pass"));
await check("RPL-559 에픽으로 들어가는 하위 PR 도 허용", () => expect({ base: EPIC559 }, "pass"));
await check("보호 파일이 있어도 에픽 대상이면 Owner 확인 없이 허용", () => expect({ files: [PROTECTED] }, "pass"));
await check("에픽: 검수 기록이 없으면 거부", () => expect({ comments: [] }, "deny", /검수 기록이 없습니다/));
await check("에픽: 검수 뒤 HEAD 가 바뀌면(옛 HEAD 기록) 거부", () => expect({ comments: [rec({ HEAD: OLD })] }, "deny", /같은 HEAD/));
await check("에픽: 명령의 SHA 와 현재 HEAD 가 다르면 거부", () => expect({ sha: OLD, comments: [rec({ HEAD: OLD })] }, "deny", /HEAD 가 바뀌었습니다/));
await check("에픽: 조직 밖 작성자의 기록은 세지 않는다", () => expect({ comments: [rec({ by: "NONE" })] }, "deny", /검수 기록이 없습니다/));
await check("에픽: Writer 와 Reviewer 가 같으면 거부", () => expect({ comments: [rec({ Reviewer: "W-1" })] }, "deny", /같습니다/));
await check("에픽: 체크 실패·진행 중·없음·조회 실패는 거부", () => {
  for (const checks of [RED, PENDING, NONE, "error"]) expect({ checks }, "deny", /체크/);
});
await check("에픽: 포크 PR 은 거부", () => expect({ facts: { headRepo: "someone/platform-services" } }, "deny", /포크/));
await check("에픽: 에픽끼리의 병합은 거부", () => expect({ head: EPIC559 }, "deny", /에픽끼리/));

// ── 2. 등록·이름·비상 기준 ───────────────────────────────────────
await check("등록되지 않은 저장소의 에픽은 거부하고 할 일을 알린다", () => expect({ repo: HARNESS }, "deny", /등록되지 않은 저장소/));
await check("형식이 다른 에픽 이름은 거부한다", () => {
  for (const base of ["epic/foo", "epic/RPL-0-x", "epic/RPL-1", "epic/RPL-1-Upper", "epic/RPL-1-a/b", "epic/RPL-1-a-", "epic/rpl-1-a", "Epic/RPL-1-a", "epic/RPL-1-a\n"]) expect({ base }, "deny", /에픽 형식이 다릅니다/);
});
await check("등록되지 않은 브랜치는 거부하고 할 일을 알린다", () => expect({ base: "develop" }, "deny", /등록되지 않은 브랜치/));
await check("dev → main 승격은 거부한다", () => expect({ base: "main", head: "dev" }, "deny", /Owner 확인 대상.*main 승격입니다/));
await check("저장소 이름이 GitHub 의 실제 이름과 다르면 거부한다", () => expect({ repo: "ranikun-labs/Platform-Services", base: "dev", facts: { baseRepo: SVC } }, "deny", /실제 이름/));

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "rpl629-"));
const load = (mutate) => {
  const doc = JSON.parse(fs.readFileSync(DEFAULT_POLICY_PATH, "utf8"));
  mutate(doc);
  const p = path.join(tmp, "policy.json");
  fs.writeFileSync(p, JSON.stringify(doc));
  return loadBranchPolicy(p, { trust: "file" });
};
await check("에픽 정책이 없거나 깨지면 에픽 대상과 에픽 출발 PR 을 모두 닫는다", () => {
  const spec = (o) => (d) => { d.epic_branches.repos[SVC].overrides[EPIC559] = o; };
  const broken = {
    "키 없음": (d) => { delete d.epic_branches; },
    "배열": (d) => { d.epic_branches = []; },
    "모르는 키(이름 형식 확장 시도)": (d) => { d.epic_branches.pattern = ".*"; },
    "저장소 값이 깨짐": (d) => { d.epic_branches.repos[SVC] = null; },
    "예외 값 오타": spec({ to_integration: "owner-confirm", basis: "x" }),
    "예외 근거 없음": spec({ to_integration: "owner_confirm" }),
    "예외 이름 형식 오류": (d) => { d.epic_branches.repos[SVC].overrides["epic/RPL-559"] = { to_integration: "owner_confirm", basis: "x" }; },
    "통합 브랜치 표가 깨짐": (d) => { d.integration_branches = { default: [] }; },
    "경로 허용 목록이 깨짐": (d) => { d.integration_path_guard = {}; },
  };
  for (const [name, mutate] of Object.entries(broken)) {
    const bp = load(mutate);
    assert.equal(bp.epics?.open, false, name);
    expect({ bp }, "deny", /에픽 정책을 읽지 못했거나/);
    expect({ bp, base: "dev", head: EPIC559 }, "deny", /에픽 정책을 읽지 못해/);
    expect({ bp, base: "dev", head: "feat/RPL-700-x" }, "deny", /에픽 정책을 읽지 못해/);
  }
});
await check("비상 기준: 에픽과 platform-infra 를 모두 거부한다", () => {
  const bp = loadBranchPolicy(path.join(tmp, "config", "none.json"), { trust: "base-ref" });
  assert.equal(bp.sources.integration, "failsafe");
  assert.deepEqual([...FAILSAFE_INTEGRATION_BASES.repos[INFRA]], []);
  expect({ bp }, "deny", /비상 기준/);
  for (const base of ["dev", "develop"]) expect({ bp, repo: INFRA, base, files: [DOC] }, "deny", /등록되지 않은 브랜치/);
});
await check("경로 허용 목록을 읽지 못하면 platform-infra 는 기본값(dev)으로도 열리지 않는다", () => {
  for (const mutate of [
    (d) => { d.integration_path_guard = {}; },
    (d) => { delete d.integration_path_guard; },
    (d) => { delete d.integration_path_guard; delete d.integration_branches; },
    (d) => { delete d.integration_path_guard; delete d.integration_branches.repos[INFRA]; },
  ]) expect({ bp: load(mutate), repo: INFRA, base: "dev", files: [DOC] }, "deny", /등록되지 않은 브랜치/);
});

// ── 2-1. 우리 소유가 아닌 저장소 ──────────────────────────────────────
const FOREIGN = "acme/payments";
const FOREIGN_RE = /등록되지 않은 외부 저장소라 AI가 병합하지 않습니다/;
await check("외부 저장소: 등록이 없으면 대상 브랜치·파일·정책 상태와 무관하게 거부하고 확인 창도 띄우지 않는다", () => {
  const failsafe = loadBranchPolicy(path.join(tmp, "config", "none.json"), { trust: "base-ref" });
  const fallback = load((d) => { delete d.integration_branches; });
  for (const bp of [file, failsafe, fallback]) {
    for (const base of ["dev", "develop", "main", EPIC]) {
      for (const files of [[CODE], [PROTECTED]]) {
        const r = expect({ bp, repo: FOREIGN, base, files }, "deny", FOREIGN_RE);
        assert.doesNotMatch(r.why, /integration_branches|epic_branches|review-policy|Owner 가 처리/, "우리 정책에 등록하도록 유도하지 않는다");
      }
    }
  }
});
await check("외부 저장소: 소유자가 비슷한 이름이어도 우리 저장소로 보지 않는다", () => {
  for (const repo of ["ranikun-labs-x/platform-services", "x-ranikun-labs/platform-services", "ranikun/platform-services", "acme/ranikun-labs"]) expect({ repo, base: "dev" }, "deny", FOREIGN_RE);
});
await check("외부 저장소: pr-finish 가 쓰는 판정도 같은 이유로 거부한다", () => {
  const r = verifyMergeBoundary({ repo: FOREIGN, pr: PR, sha: HEAD, base: "dev", baseSha: BASE_SHA, branchPolicy: file, policy, checksByCaller: true, facts: { headSha: HEAD, baseRef: "dev", baseSha: BASE_SHA, headRepo: FOREIGN, baseRepo: FOREIGN, headRef: "feat/x", files: [CODE] } });
  assert.equal(r.ok, false);
  assert.equal(r.code, undefined);
  assert.match(r.message, FOREIGN_RE);
});
await check("외부 저장소: 명시 등록과 경로 허용 목록이 있으면 기존 계약대로 판정한다", () => {
  const listed = (d) => { d.integration_branches.repos[FOREIGN] = ["develop"]; };
  const bp = load((d) => { listed(d); d.integration_path_guard.repos[FOREIGN] = { allow_globs: ["docs/**"] }; });
  expect({ bp, repo: FOREIGN, base: "develop", files: [DOC] }, "pass");
  expect({ bp, repo: FOREIGN, base: "develop", files: [CODE] }, "ask");
  expect({ bp, repo: FOREIGN, base: "dev", files: [DOC] }, "deny", /등록되지 않은 브랜치/);
  expect({ bp: load(listed), repo: FOREIGN, base: "develop", files: [DOC] }, "deny", FOREIGN_RE);
});
await check("우리 저장소: 등록하지 않아도 dev 는 기본값으로 열리고 소유자 대소문자를 가리지 않는다", () => {
  for (const repo of [SVC, "ranikun-labs/harness-foundation-docs", "ranikun-labs/not-listed", "aixion1506/ai-instructions", "Ranikun-Labs/not-listed", "AIXION1506/ai-instructions"]) {
    expect({ repo, base: "dev", comments: [] }, "pass");
    expect({ repo, base: "develop" }, "deny", /등록되지 않은 브랜치/);
    expect({ repo, base: "main" }, "deny", /main 승격입니다/);
  }
});
await check("우리 저장소: oh-my-ai·platform-infra 의 대상 브랜치는 그대로다", () => {
  const table = { [HARNESS]: { dev: true, master: true, main: false, develop: false }, [INFRA]: { dev: true, master: false, main: false, develop: false } };
  for (const [repo, bases] of Object.entries(table)) for (const [base, open] of Object.entries(bases)) assert.equal(boundary.isIntegrationBase(repo, base, file), open, `${repo} ${base}`);
});
await check("저장소 이름이 owner/repo 형식이 아니면 기본값을 쓰지 않는다", () => {
  for (const repo of ["", "ranikun-labs", "ranikun-labs/", "/x", "ranikun-labs/a/b", "ranikun-labs/..", "ranikun-labs/a b", " ranikun-labs/a", "ranikun-labs/a\n", null, undefined]) {
    assert.equal(boundary.isIntegrationBase(repo, "dev", file), false, JSON.stringify(repo));
    assert.equal(boundary.classifyMergeBase(repo, "dev", file).kind, null, JSON.stringify(repo));
  }
});

// ── 3. 통합 브랜치 대상 ─────────────────────────────────────────
await check("일반 → dev: 검수 기록 없이도 체크가 통과하면 허용(advisory 유지)", () => expect({ base: "dev", comments: [] }, "pass"));
await check("일반 → dev: 체크가 0개면 기존처럼 허용", () => expect({ base: "dev", checks: NONE }, "pass"));
await check("일반 → dev: 체크 실패·진행 중·조회 실패는 거부", () => {
  for (const checks of [RED, PENDING, "error"]) expect({ base: "dev", checks }, "deny", /체크/);
});
await check("보호 대상 → dev: Owner 확인 창", () => {
  const r = expect({ base: "dev", files: [PROTECTED] }, "ask");
  for (const part of [`${SVC}#${PR}`, "대상 브랜치: dev", HEAD, "merge_method=rebase", PROTECTED]) assert.ok(r.why.includes(part), part);
  assert.doesNotMatch(r.why, /거부합니다/);
});
await check("에픽 → dev: 검수 기록과 체크가 있으면 허용", () => expect({ base: "dev", head: EPIC }, "pass"));
await check("에픽 → dev: 하위 PR HEAD 의 검수 기록으로는 통과하지 못한다", () => expect({ base: "dev", head: EPIC, comments: [rec({ HEAD: OLD })] }, "deny", /하위 PR 의 기록은 쓰지 않습니다/));
await check("에픽 → dev: 체크 실패·없음은 거부", () => {
  for (const checks of [RED, NONE]) expect({ base: "dev", head: EPIC, checks }, "deny", /체크/);
});
await check("에픽 → dev: 누적 변경에 보호 파일이 섞이면 Owner 확인 창", () => expect({ base: "dev", head: EPIC, files: [CODE, PROTECTED] }, "ask", /ci\.yml/));
await check("에픽 → dev: 파일 목록이 비었거나 상한에 닿으면 거부", () => {
  for (const files of [[], Array.from({ length: 3000 }, (_, i) => `docs/${i}.md`)]) expect({ base: "dev", head: EPIC, files }, "deny", /변경 파일 목록/);
});
await check("RPL-559 에픽 → dev: 보호 파일이 없어도 Owner 확인 창(두 저장소)", () => {
  for (const repo of [SVC, "ranikun-labs/harness-foundation-docs"]) {
    const r = expect({ repo, base: "dev", head: EPIC559, files: [DOC] }, "ask", /DEC-178/);
    assert.match(r.why, /보호 확인 경로 0개/);
  }
});
await check("RPL-559 에픽 → dev: 검수 기록이 없으면 확인 창도 뜨지 않는다", () => expect({ base: "dev", head: EPIC559, files: [DOC], comments: [] }, "deny", /검수 기록이 없습니다/));
await check("등록 저장소에서 형식이 다른 에픽 → dev 는 거부", () => expect({ base: "dev", head: "epic/RPL-559-Identity-dynamodb" }, "deny", /에픽 형식이 다릅니다/));

// ── 3-1. 커밋 이력으로 판정하는 에픽 예외 ─────────────────────────────
await check("이력: Owner 확인 에픽의 커밋이 든 작업 브랜치 → dev 는 확인 창", () => {
  for (const repo of [SVC, "ranikun-labs/harness-foundation-docs"]) expect({ repo, base: "dev", head: "feat/RPL-700-x", history: history(true) }, "ask", /RPL-559-identity-dynamodb.*DEC-178/s);
});
await check("이력: Owner 확인 에픽의 커밋이 든 작업 브랜치 → 다른 에픽은 거부", () => expect({ base: EPIC, history: history(true) }, "deny", /다른 에픽으로 병합할 수 없습니다/));
await check("이력: Owner 확인 에픽의 커밋이 든 다른 에픽 → dev 는 확인 창", () => expect({ base: "dev", head: EPIC, history: history(true) }, "ask", /DEC-178/));
await check("이력: 확인 창 조건(검수 기록·체크·같은 저장소)이 빠지면 거부", () => {
  const c = { base: "dev", history: history(true) };
  expect({ ...c, comments: [] }, "deny", /검수 기록이 없습니다/);
  expect({ ...c, checks: NONE }, "deny", /체크/);
  expect({ ...c, facts: { headRepo: "someone/platform-services" } }, "deny", /포크/);
  expect({ ...c, input: { agent_id: "sub-1" } }, "deny", /하위 에이전트/);
});
await check("이력: 에픽 자신이 대상이거나 커밋이 없으면 기존 규칙 그대로 허용", () => {
  expect({ base: EPIC559, history: null }, "pass");
  expect({ base: "dev", comments: [] }, "pass");
  expect({ base: "dev", head: EPIC }, "pass");
});
await check("이력: 읽기 실패·형식 이상은 다시 실행하도록 거부", () => {
  for (const h of [null, {}, { [EPIC559]: null }, { [EPIC559]: { state: "read" } }, { [EPIC559]: { state: "read", contains: "false" } }, { [EPIC559]: { state: "read", contains: false } }]) {
    for (const base of ["dev", EPIC]) expect({ base, history: h }, "deny", /다시 실행/);
  }
});
await check("이력: 파일 목록을 끝까지 확인하지 못하면 들어 있는 것과 같게 다룬다", () => {
  expect({ base: "dev", history: history(false, false) }, "ask", /끝까지 확인하지 못했습니다/);
  expect({ base: EPIC, history: history(false, false) }, "deny", /끝까지 확인하지 못했습니다/);
});
await check("이력: 등록된 에픽 브랜치가 원격에 없으면 정책 항목을 정리하도록 안내하며 거부", () => expect({ base: "dev", history: { [EPIC559]: { state: "missing" } } }, "deny", /overrides 에서 이 항목을 정리/));

// ── 4. platform-infra ────────────────────────────────────────────
const infra = { repo: INFRA, base: "dev" };
await check("platform-infra dev: 문서만 바꾸면 허용", () => expect({ ...infra, files: ["docs/a.md", "README.md"] }, "pass"));
await check("platform-infra dev: .tf 는 확인 창", () => expect({ ...infra, files: ["docs/a.md", "environments/dev/main.tf"] }, "ask", /environments\/dev\/main\.tf/));
await check("platform-infra dev: 확인 창은 허용 경로 밖 파일과 다른 보호 파일을 함께 보여 준다", () => {
  const r = expect({ ...infra, files: ["docs/auth-guide.md", "docs/a.md", "a.tf"] }, "ask", /보호 확인 경로 2개/);
  assert.match(r.why, /docs\/auth-guide\.md, a\.tf/);
});
await check("platform-infra dev: .tf 는 검수 기록·체크가 없으면 거부", () => {
  expect({ ...infra, files: ["a.tf"], comments: [] }, "deny", /검수 기록이 없습니다/);
  for (const checks of [RED, PENDING, NONE]) expect({ ...infra, files: ["a.tf"], checks }, "deny", /체크/);
});
await check("platform-infra: 전용 키가 이전 값을 대체하고, 키가 없거나 깨지면 닫힌다", () => {
  const doc = JSON.parse(fs.readFileSync(DEFAULT_POLICY_PATH, "utf8"));
  assert.deepEqual(doc.integration_branches.repos[INFRA], ["develop"], "갱신 전 설치본이 읽는 값은 바꾸지 않는다");
  assert.deepEqual([...file.integration.repos[INFRA]], ["dev"]);
  const set = (v) => (d) => { d.guarded_integration_branches = v; };
  const closed = {
    "키 없음": (d) => { delete d.guarded_integration_branches; },
    "저장소 없음": set({ repos: {} }),
    "null": set(null),
    "repos 없음": set({}),
    "모르는 키": set({ repos: { [INFRA]: ["dev"] }, default: ["dev"] }),
    "빈 목록": set({ repos: { [INFRA]: [] } }),
    "문자열": set({ repos: { [INFRA]: "dev" } }),
    "승격 이름": set({ repos: { [INFRA]: ["dev", "main"] } }),
    "다른 저장소": set({ repos: { [INFRA]: ["dev"], [SVC]: ["dev"] } }),
    "통합 브랜치 표 없음": (d) => { delete d.integration_branches; },
  };
  for (const [name, mutate] of Object.entries(closed)) {
    const bp = load(mutate);
    assert.deepEqual([...bp.integration.repos[INFRA]], [], name);
    for (const base of ["dev", "develop"]) expect({ bp, repo: INFRA, base, files: [DOC] }, "deny", /등록되지 않은 브랜치/);
    if (name !== "통합 브랜치 표 없음") expect({ bp, base: "dev" }, "pass");
  }
});
await check("platform-infra: develop 은 더 이상 대상이 아니다", () => expect({ repo: INFRA, base: "develop", files: [DOC] }, "deny", /등록되지 않은 브랜치/));
await check("platform-infra: 파일 목록을 확인하지 못하면 확인 창 없이 거부", () => expect({ ...infra, files: [] }, "deny", /변경 파일 목록/));
await check("확인 창을 쓸 수 없는 요청은 거부(권한 모드 없음·우회 모드·하위 에이전트·표준이 아닌 명령)", () => {
  const cases = [{ ...infra, files: ["a.tf"] }, { base: "dev", head: EPIC559, files: [DOC] }, { base: "dev", files: [PROTECTED] }];
  for (const c of cases) {
    expect({ ...c, noMode: true }, "deny", /확인 창을 띄우지 않았습니다/);
    expect({ ...c, input: { permission_mode: "bypassPermissions" } }, "deny", /확인 창을 띄우지 않았습니다/);
    expect({ ...c, input: { agent_id: "sub-1" } }, "deny", /하위 에이전트/);
    expect({ ...c, command: `gh api -X PUT repos/${c.repo ?? SVC}/pulls/${PR}/merge -f merge_method=rebase -f sha=${HEAD} -f commit_title=x` }, "deny", /표준 단일 형태/);
  }
});

// ── 5. 병합 방식 ────────────────────────────────────────────────
await check("에픽: dev 동기화 PR 만 merge commit 을 허용한다", () => {
  expect({ method: "merge", epicSync: SYNC }, "pass");
  expect({ method: "merge", epicSync: { headInSource: "behind", parentCount: 1 } }, "pass");
});
await check("에픽: 동기화가 아닌 merge commit 은 거부한다", () => {
  for (const epicSync of [NOT_SYNC, { headInSource: "ahead", parentCount: 1 }, { ...SYNC, firstInEpic: "ahead" }, { ...SYNC, secondInSource: "diverged" }, { ...SYNC, secondInSource: "ahead" }]) {
    expect({ method: "merge", epicSync }, "deny", /동기화 PR 에만/);
  }
});
await check("에픽: 동기화 여부를 읽지 못하면 병합 방식을 고르지 않고 다시 실행하도록 거부한다", () => {
  for (const method of ["rebase", "merge"]) expect({ method, epicSync: null }, "deny", /다시 실행/);
});
await check("에픽: 동기화 PR 도 검수 기록과 체크가 필요하다", () => {
  expect({ method: "merge", epicSync: SYNC, comments: [] }, "deny", /검수 기록이 없습니다/);
  expect({ method: "merge", epicSync: SYNC, checks: RED }, "deny", /체크/);
});
await check("에픽: squash 는 거부한다", () => expect({ method: "squash", epicSync: SYNC }, "deny", /에픽 병합은/));
await check("dev 대상은 에픽 동기화 사실이 있어도 merge commit 을 열지 않는다", () => expect({ base: "dev", method: "merge", epicSync: SYNC }, "deny", /순수 동기화로 확인되지 않아/));

// ── 6. pr-finish 와 같은 판정 ────────────────────────────────────
await check("verifyMergeBoundary: platform-infra .tf 와 RPL-559 는 확인 창이 아니라 거부로 남는다(pr-finish·CLI)", () => {
  const v = (repo, headRef, files) => verifyMergeBoundary({ repo, pr: PR, sha: HEAD, base: "dev", baseSha: BASE_SHA, branchPolicy: file, policy, checksByCaller: true, listComments: () => [rec()], facts: { headSha: HEAD, baseRef: "dev", baseSha: BASE_SHA, headRepo: repo, baseRepo: repo, headRef, files } });
  for (const r of [v(INFRA, "feat/x", ["a.tf"]), v(SVC, EPIC559, [DOC])]) {
    assert.equal(r.ok, false);
    assert.equal(r.code, "owner_confirm_required");
  }
});
await check("pr-finish: 에픽 동기화 PR 은 판정이 고른 merge 로, 일반 PR 은 rebase 로 요청한다", async () => {
  for (const [epicSync, want] of [[SYNC, "merge"], [NOT_SYNC, "rebase"]]) {
    const calls = [];
    const gh = (args) => {
      calls.push(args.join(" "));
      if (args.includes("PUT")) return JSON.stringify({ merged: true, sha: OLD });
      if (args[1].includes("/check-runs")) return JSON.stringify(GREEN);
      if (args[1].endsWith("/status")) return JSON.stringify({ state: "pending", statuses: [] });
      return JSON.stringify({ state: "open", mergeable: true, title: "t", head: { sha: HEAD }, base: { ref: EPIC, sha: BASE_SHA } });
    };
    const verifyBoundary = ({ repo, pr, sha, base, baseSha }) => ({ ...verifyMergeBoundary({ repo, pr, sha, base, baseSha, branchPolicy: file, policy, checksByCaller: true, listComments: () => [rec()], facts: { headSha: HEAD, baseRef: EPIC, baseSha: BASE_SHA, headRepo: SVC, baseRepo: SVC, headRef: "feat/x", files: [CODE], epicSync, epicHistory: history(false) } }), branchPolicy: file });
    const r = await finishPr({ repo: SVC, pr: PR, sha: HEAD, timeoutMin: 1 }, { gh, verifyBoundary, sleep: async () => {} });
    assert.equal(r.merged, true, r.message);
    assert.ok(calls.at(-1).includes(`merge_method=${want} `), calls.at(-1));
  }
});

// ── 7. 읽기 경로 두 곳(훅의 동시 읽기, pr-finish 의 순차 읽기)이 같은 동기화 사실을 준다 ──────────────
fs.writeFileSync(path.join(tmp, "gh"), `#!/usr/bin/env node
const s = JSON.parse(process.env.STUB);
const ep = process.argv[3] ?? "";
const repo = { full_name: "${SVC}" };
const out = (v) => process.stdout.write(typeof v === "string" ? v : JSON.stringify(v));
if (ep.includes("/matching-refs/heads/epic/")) out([{ ref: "refs/heads/${EPIC559}" }]);
else if (ep.includes("/matching-refs/")) out([]);
else if (ep.includes("per_page=100&page=") && ep.includes("/compare/")) out({ total: 0, shas: [], commits: [], files: [] });
else if (ep.includes("/git/commits/")) { if (s.fail) process.exit(1); out(s.parents); }
else if (ep.includes("/compare/refs%2Fheads%2Fdev...${HEAD}")) out(s.headInDev ?? "diverged");
else if (ep.includes("/compare/refs%2Fheads%2Fdev...")) out(s.second ?? "behind");
else if (ep.includes("/compare/")) out("ahead");
else if (ep.endsWith("/files")) out("${CODE}\\t\\t${OLD}\\tmodified\\n");
else if (ep.includes("/comments")) out([${JSON.stringify(rec())}]);
else if (ep.includes("/check-runs")) out(${JSON.stringify(GREEN)});
else out({ state: "open", title: "t", user: { login: "w" }, mergeable: true, mergeable_state: "clean", changed_files: 1,
  base: { ref: s.base, sha: "${BASE_SHA}", repo }, head: { ref: "chore/sync", sha: "${HEAD}", repo } });
`, { mode: 0o755 });
const envFor = (s) => ({ ...process.env, PATH: `${tmp}:${process.env.PATH}`, STUB: JSON.stringify({ base: EPIC, parents: [BASE_SHA, DEV_SHA], ...s }) });
await check("읽기 경로: 동기화 병합 커밋은 두 경로 모두 merge 허용, 아니면 거부", () => {
  const decide = (s) => {
    const seq = prMergeFacts(SVC, PR, tmp, envFor(s));
    const par = prefetchMergeFacts(SVC, PR, HEAD, tmp, envFor(s))?.facts;
    assert.ok(seq && par, "PR 사실을 읽어야 한다");
    assert.deepEqual(par.epicSync, seq.epicSync);
    const input = { tool_name: "Bash", cwd: tmp, tool_input: { command: `gh api -X PUT repos/${SVC}/pulls/${PR}/merge -f merge_method=merge -f sha=${HEAD}` } };
    return evaluateMergeBoundaryGuard(input, envFor(s), { branchPolicy: file, delta: policy.delta })?.hookSpecificOutput.permissionDecision ?? "pass";
  };
  assert.equal(decide({}), "pass");
  assert.equal(decide({ headInDev: "behind", parents: [DEV_SHA] }), "pass");
  assert.equal(decide({ parents: [DEV_SHA] }), "deny");
  assert.equal(decide({ parents: [OLD, DEV_SHA] }), "deny");
  assert.equal(decide({ second: "diverged" }), "deny");
  assert.equal(decide({ fail: true }), "deny");
  assert.equal(prMergeFacts(SVC, PR, tmp, envFor({ base: "dev" })).epicSync, null);
});

// ── 8. 이력 읽기: 실제 git 이력 위에서 두 읽기 경로를 지난다 ──────────────────────────────
{
  const repoDir = path.join(tmp, "repo");
  const bin = path.join(tmp, "bin");
  fs.mkdirSync(repoDir);
  fs.mkdirSync(bin);
  // 커밋마다 시각을 1분씩 늘린다. 실제 커밋처럼 원저작 시각이 서로 다르고, 옮긴 커밋은 git 이 원래 값을 보존한다.
  let clock = Date.UTC(2026, 0, 1);
  const git = (...a) => {
    clock += 60000;
    const at = new Date(clock).toISOString();
    return execFileSync("git", ["-C", repoDir, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...a], {
      encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], env: { ...process.env, GIT_AUTHOR_DATE: at, GIT_COMMITTER_DATE: at },
    }).trim();
  };
  const lines = (tag, count) => Array.from({ length: count }, (_, k) => `${tag} ${k}\n`).join("");
  const commit = (m, files = {}) => {
    for (const [name, body] of Object.entries(files)) {
      const at = path.join(repoDir, name);
      if (body === null) { fs.rmSync(at); continue; }
      fs.mkdirSync(path.dirname(at), { recursive: true });
      fs.writeFileSync(at, body);
    }
    git("add", "-A");
    git("commit", "-q", "--allow-empty", "-m", m);
    return git("rev-parse", "HEAD");
  };
  const at = (start) => git("checkout", "-q", "--detach", start);
  const head = () => git("rev-parse", "HEAD");
  const mergeDev = () => { git("merge", "-q", "--no-ff", "-m", "merge dev", "dev"); return head(); };
  git("init", "-q", "-b", "dev");
  const d0 = commit("d0", { "src/a": lines("a", 20), "src/b": lines("b", 20), "src/gone": lines("gone", 20) });
  git("checkout", "-q", "-b", EPIC559);
  const e1 = commit("e1", { "src/a": lines("a", 20) + "epic\n" });
  const e2 = commit("e2", { "src/new": lines("new", 15) });
  const e3 = commit("e3", { "src/gone": null, "src/empty": "", "src/tiny": "x\n" });
  git("checkout", "-q", "dev");
  commit("d1", { "src/c": lines("c", 20) });
  git("checkout", "-q", EPIC559);
  mergeDev();
  git("checkout", "-q", "dev");
  const d2 = commit("d2", { "src/d": lines("d", 20) });
  const make = (start, fn) => { at(start); fn(); return head(); };
  const own = (n) => ({ [`work/${n}`]: lines(n, 20) });
  // 에픽 작업이 든 head
  const held = {
    part: e1,
    partPlus: make(e1, () => commit("x1", own("x1"))),
    crossed: make(e1, () => { commit("x2", own("x2")); mergeDev(); }),
    rebased: make(e3, () => git("rebase", "-q", "--onto", d2, d0)),
    picked: make(d2, () => git("cherry-pick", e2)),
    pickedEdited: make(d2, () => { git("cherry-pick", e1); fs.appendFileSync(path.join(repoDir, "src/a"), "more\n"); git("commit", "-q", "-a", "--amend", "--no-edit"); }),
    squashed: make(d2, () => { git("merge", "-q", "--squash", EPIC559); commit("sq"); }),
    someFiles: make(d2, () => commit("some", { "src/new": lines("new", 15), ...own("some") })),
    renamed: make(d2, () => commit("ren", { "lib/other": lines("new", 15) })),
  };
  // 에픽 작업이 없는 정상 head
  const clean = {
    plain: make(d2, () => commit("y1", own("y1"))),
    old: make(d0, () => commit("y2", own("y2"))),
    oldSynced: make(d0, () => { commit("y3", own("y3")); mergeDev(); }),
    many: make(d2, () => { for (let k = 0; k < 130; k++) commit(`z${k}`, k === 0 ? own("z") : {}); }),
    sameFileOtherEdit: make(d2, () => commit("y4", { "src/a": lines("a", 20) + "other\n" })),
    sameDelete: make(d2, () => commit("y5", { "src/gone": null })),
    sameEmpty: make(d2, () => commit("y6", { "src/empty": "", "src/blank": "" })),
    sameTinyElsewhere: make(d2, () => commit("y7", { "lib/tiny": "x\n" })),
  };
  const child = make(EPIC559, () => commit("child", own("child")));
  assert.notEqual(git("rev-parse", `${held.rebased}~2`), e1, "옮긴 커밋은 SHA 가 달라야 한다");
  assert.equal(git("merge-base", "--all", EPIC559, held.crossed).split("\n").length, 2, "공통 조상이 여러 개인 이력이어야 한다");
  fs.writeFileSync(path.join(bin, "gh"), `#!/usr/bin/env node
const { execFileSync } = require("node:child_process");
const s = JSON.parse(process.env.STUB);
const ep = process.argv[3] ?? "";
const git = (...a) => execFileSync("git", ["-C", ${JSON.stringify(repoDir)}, ...a], { encoding: "utf8" }).trim();
const repo = { full_name: "${SVC}" };
const out = (v) => process.stdout.write(typeof v === "string" ? v : JSON.stringify(v));
const NAMES = { A: "added", M: "modified", D: "removed", R: "renamed", T: "changed", C: "copied" };
const changed = (range) => {
  const count = Object.fromEntries(git("diff", "--numstat", "--no-renames", range).split("\\n").filter(Boolean).map((l) => { const [a, d, p] = l.split("\\t"); return [p, [Number(a), Number(d)]]; }));
  return git("diff", "--raw", "--no-abbrev", "-M", range).split("\\n").filter(Boolean).map((l) => {
    const [meta, a, b] = l.split("\\t");
    const f = meta.split(" ");
    const [add, del] = count[b ?? a];
    return { path: b ?? a, prev: b ? a : "", blob: f[4][0] === "D" ? f[2] : f[3], status: NAMES[f[4][0]], additions: add, changes: add + del };
  });
};
const prFiles = changed("refs/heads/" + (s.base === "${EPIC559}" ? s.base : "dev") + "..." + s.head);
const cmp = /compare\\/(.+)\\.\\.\\.([^?]+)\\?per_page=100&page=(\\d+)/.exec(ep);
if (ep.includes("/matching-refs/heads/epic/")) { if (s.refs === "fail") process.exit(1); out(s.refs ?? [{ ref: "refs/heads/${EPIC559}" }]); }
else if (ep.includes("/matching-refs/")) out([]);
else if (cmp) {
  if (s.compare === "fail") process.exit(1);
  const all = git("rev-list", decodeURIComponent(cmp[1]) + ".." + decodeURIComponent(cmp[2])).split("\\n").filter(Boolean);
  const from = (Number(cmp[3]) - 1) * 100;
  const shas = all.slice(from, from + 100).slice(s.compare === "short" ? 1 : 0);
  const commits = shas.map((sha) => { const [by, at] = git("show", "-s", "--format=%ae %at", sha).split(" "); return { sha, by, at }; });
  const files = s.compare === "noFiles" ? null : from > 0 ? [] : changed(decodeURIComponent(cmp[1]) + "..." + decodeURIComponent(cmp[2]));
  while (s.compare === "cut" && files.length < 300) files.push({ path: "pad/" + files.length, blob: "${OLD}", status: "modified", additions: 1, changes: 1 });
  out({ total: all.length, shas, commits, files });
}
else if (ep.includes("/git/commits/")) out(["${BASE_SHA}"]);
else if (ep.includes("/compare/")) out("diverged");
else if (ep.endsWith("/files")) out(prFiles.map((f) => [f.path, f.prev, s.noBlob ? "" : f.blob, f.status].join("\\t") + "\\n").join(""));
else if (ep.includes("/comments")) out([{ author_association: "MEMBER", body: "Review: MERGE_READY\\nHEAD: " + s.head + "\\nWriter: w\\nReviewer: r" }]);
else if (ep.includes("/check-runs")) out(${JSON.stringify(GREEN)});
else out({ state: "open", title: "t", user: { login: "w" }, mergeable: true, mergeable_state: "clean", changed_files: prFiles.length,
  base: { ref: s.base ?? "dev", sha: "${BASE_SHA}", repo }, head: { ref: "feat/x", sha: s.head, repo } });
`, { mode: 0o755 });
  const decide = (head, s = {}) => {
    const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, STUB: JSON.stringify({ head, ...s }) };
    const seq = prMergeFacts(SVC, PR, tmp, env, { epics: [EPIC559] });
    const par = prefetchMergeFacts(SVC, PR, head, tmp, env, { epics: [EPIC559] })?.facts;
    assert.ok(seq && par, "PR 사실을 읽어야 한다");
    assert.deepEqual(par.epicHistory, seq.epicHistory);
    const input = { tool_name: "Bash", cwd: tmp, permission_mode: "default", tool_input: { command: `gh api -X PUT repos/${SVC}/pulls/${PR}/merge -f merge_method=rebase -f sha=${head}` } };
    return evaluateMergeBoundaryGuard(input, env, { branchPolicy: file, delta: policy.delta })?.hookSpecificOutput.permissionDecision ?? "pass";
  };
  for (const [k, sha] of Object.entries(held)) {
    await check(`이력·내용 판정: 에픽 작업이 든 head(${k}) → dev 는 확인 창, 다른 에픽은 거부`, () => {
      assert.equal(decide(sha), "ask", "dev");
      assert.equal(decide(sha, { base: EPIC }), "deny", "다른 에픽");
    });
  }
  await check("이력·내용 판정: 에픽 자신으로 가는 하위 PR 은 허용", () => {
    assert.equal(decide(child, { base: EPIC559 }), "pass");
    assert.equal(decide(held.rebased, { base: EPIC559 }), "pass");
  });
  for (const [k, sha] of Object.entries(clean)) {
    await check(`이력·내용 판정: 정상 head(${k})는 dev 와 다른 에픽 모두 오탐하지 않는다`, () => {
      assert.equal(decide(sha), "pass", "dev");
      assert.equal(decide(sha, { base: EPIC }), "pass", "다른 에픽");
    });
  }
  await check("이력 읽기: 조회 실패·불완전한 목록·브랜치 없음은 정상 PR 도 거부", () => {
    for (const s of [{ compare: "fail" }, { compare: "short" }, { refs: "fail" }, { refs: {} }, { refs: [] }]) assert.equal(decide(clean.plain, s), "deny", JSON.stringify(s));
  });
  await check("내용 읽기: 파일 목록이 잘렸거나 내용 값이 없으면 dev 는 확인 창, 다른 에픽은 거부", () => {
    for (const s of [{ compare: "cut" }, { compare: "noFiles" }, { noBlob: true }]) {
      assert.equal(decide(clean.plain, s), "ask", JSON.stringify(s));
      assert.equal(decide(clean.plain, { ...s, base: EPIC }), "deny", JSON.stringify(s));
    }
  });
}

fs.rmSync(tmp, { recursive: true, force: true });
assert.deepEqual(failures, [], `RPL-629 실패 ${failures.length}건`);
console.log(`test-merge-boundary-epic: ${n} checks passed`);
