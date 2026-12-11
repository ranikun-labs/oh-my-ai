#!/usr/bin/env node
// Offline test for the CI owner-approval gate of the git rules snapshot.
// Uses an injected fake GitHub API, so it never touches the network.
//
// Usage: node scripts/test-rules-snapshot-approval.mjs
import { runCheck } from "./ci/check-rules-snapshot-approval.mjs";

const REPO = "example/repo";
const PR = 1;
const HEAD = "a".repeat(40);
const OLD = "b".repeat(40);
const AUTHOR = "author-login";
const OWNER = "owner-login";
const OTHER = "other-login";
const SNAPSHOT = "scripts/fixtures/git-rules-section.snapshot.md";
const PER_PAGE = 100;

// Fake API: serves the PR object and paginated file / review lists.
function fakeApi({ files = [], reviews = [] }) {
  const paged = (rows, query) => {
    const page = Number(new URLSearchParams(query).get("page") ?? "1");
    return rows.slice((page - 1) * PER_PAGE, page * PER_PAGE);
  };
  return async (route) => {
    const [pathname, query = ""] = route.split("?");
    if (pathname === `/repos/${REPO}/pulls/${PR}`) return { head: { sha: HEAD }, user: { login: AUTHOR } };
    if (pathname === `/repos/${REPO}/pulls/${PR}/files`) return paged(files, query);
    if (pathname === `/repos/${REPO}/pulls/${PR}/reviews`) return paged(reviews, query);
    throw new Error(`unexpected API route in test: ${route}`);
  };
}

const file = (filename) => ({ filename, status: "modified" });
const review = (user, state, commit_id = HEAD) => ({ user: { login: user }, state, commit_id });
const env = (owners) => ({ GITHUB_REPOSITORY: REPO, PR_NUMBER: String(PR), ...(owners === undefined ? {} : { RULES_OWNER_LOGINS: owners }) });

const CHANGED = [file("instructions/harness.md"), file(SNAPSHOT)];
const UNCHANGED = [file("instructions/harness.md")];

const CHECK_SCRIPT = "scripts/ci/check-rules-snapshot-approval.mjs";
const WORKFLOW = ".github/workflows/rules-snapshot-owner-approval.yml";
const CONTRACT_TEST = "scripts/test-git-rules-contract.mjs";
const REVIEW_POLICY = "config/review-policy.json";
const WORKFLOW_PR = ".github/workflows/rules-snapshot-owner-approval-pr.yml";

const cases = [
  {
    name: "snapshot unchanged -> pass",
    api: { files: UNCHANGED },
    env: env(""),
    expectOk: true,
  },
  {
    name: "only instructions/harness.md changed (not protected) -> pass",
    api: { files: [file("instructions/harness.md"), file("README.md")] },
    env: env(OWNER),
    expectOk: true,
  },
  {
    name: "check script changed, no approval -> fail",
    api: { files: [file(CHECK_SCRIPT)] },
    env: env(OWNER),
    expectOk: false,
    mustMention: CHECK_SCRIPT,
  },
  {
    name: "check script changed, owner approval on head -> pass",
    api: { files: [file(CHECK_SCRIPT)], reviews: [review(OWNER, "APPROVED")] },
    env: env(OWNER),
    expectOk: true,
  },
  {
    // RPL-264 FAIL→PASS: pull_request 쪽 검사 워크플로만 바꾼 PR 은 승인 없으면 실패해야 한다.
    // 이 파일은 PR head 정의로 실행되므로 목록에 없으면 PR 이 자기 검사를 끌 수 있다.
    name: "pr-variant workflow changed alone, no approval -> fail (RPL-264)",
    api: { files: [file(WORKFLOW_PR)] },
    env: env(OWNER),
    expectOk: false,
    mustMention: WORKFLOW_PR,
  },
  {
    name: "workflow changed, no approval -> fail",
    api: { files: [file(WORKFLOW)] },
    env: env(OWNER),
    expectOk: false,
    mustMention: WORKFLOW,
  },
  {
    name: "contract test changed, no approval -> fail",
    api: { files: [file(CONTRACT_TEST)] },
    env: env(OWNER),
    expectOk: false,
    mustMention: CONTRACT_TEST,
  },
  {
    // RPL-264 FAIL→PASS: 정책 파일만 바꾼 PR 은 Owner 승인이 없으면 실패해야 한다(이전 코드에서는 통과했다).
    name: "review policy changed alone, no approval -> fail (RPL-264)",
    api: { files: [file(REVIEW_POLICY)] },
    env: env(OWNER),
    expectOk: false,
    mustMention: REVIEW_POLICY,
  },
  {
    name: "review policy changed alone, owner approval on head -> pass (RPL-264)",
    api: { files: [file(REVIEW_POLICY)], reviews: [review(OWNER, "APPROVED")] },
    env: env(OWNER),
    expectOk: true,
  },
  {
    name: "contract test changed, owner approval on head -> pass",
    api: { files: [file(CONTRACT_TEST)], reviews: [review(OWNER, "APPROVED")] },
    env: env(OWNER),
    expectOk: true,
  },
  {
    name: "contract test renamed away from its path -> fail without approval",
    api: { files: [{ filename: "scripts/x.mjs", previous_filename: CONTRACT_TEST, status: "renamed" }] },
    env: env(OWNER),
    expectOk: false,
  },
  {
    name: "protected path changed and RULES_OWNER_LOGINS unset -> fail (fail-closed)",
    api: { files: [file(WORKFLOW)], reviews: [review(OWNER, "APPROVED")] },
    env: env(undefined),
    expectOk: false,
    mustMention: "RULES_OWNER_LOGINS",
  },
  {
    name: "snapshot changed, no review -> fail",
    api: { files: CHANGED },
    env: env(OWNER),
    expectOk: false,
    mustMention: "에 대한 Owner 승인이 없다",
  },
  {
    name: "snapshot changed, approval by non-owner -> fail",
    api: { files: CHANGED, reviews: [review(OTHER, "APPROVED")] },
    env: env(OWNER),
    expectOk: false,
  },
  {
    name: "snapshot changed, owner approval on older commit -> fail",
    api: { files: CHANGED, reviews: [review(OWNER, "APPROVED", OLD)] },
    env: env(OWNER),
    expectOk: false,
    mustMention: "이전 커밋에 대한 승인",
  },
  {
    name: "snapshot changed, owner approval on head -> pass",
    api: { files: CHANGED, reviews: [review(OWNER, "APPROVED")] },
    env: env(OWNER),
    expectOk: true,
  },
  {
    name: "snapshot changed, RULES_OWNER_LOGINS unset -> fail (fail-closed)",
    api: { files: CHANGED, reviews: [review(OWNER, "APPROVED")] },
    env: env(undefined),
    expectOk: false,
    mustMention: "RULES_OWNER_LOGINS",
  },
  {
    name: "snapshot changed, RULES_OWNER_LOGINS empty -> fail (fail-closed)",
    api: { files: CHANGED, reviews: [review(OWNER, "APPROVED")] },
    env: env("  ,  "),
    expectOk: false,
    mustMention: "RULES_OWNER_LOGINS",
  },
  {
    name: "snapshot changed, author approval while author is listed as owner -> fail",
    api: { files: CHANGED, reviews: [review(AUTHOR, "APPROVED")] },
    env: env(`${OWNER},${AUTHOR}`),
    expectOk: false,
    mustMention: "PR 작성자 본인",
  },
  {
    name: "snapshot changed, owner approved then requested changes -> fail",
    api: { files: CHANGED, reviews: [review(OWNER, "APPROVED"), review(OWNER, "CHANGES_REQUESTED")] },
    env: env(OWNER),
    expectOk: false,
  },
  {
    name: "snapshot changed, owner approval dismissed -> fail",
    api: { files: CHANGED, reviews: [review(OWNER, "DISMISSED")] },
    env: env(OWNER),
    expectOk: false,
  },
  {
    name: "snapshot renamed away from the path -> treated as changed",
    api: { files: [{ filename: "scripts/fixtures/renamed.md", previous_filename: SNAPSHOT, status: "renamed" }] },
    env: env(OWNER),
    expectOk: false,
  },
  {
    name: "snapshot on page 2 of the file list (101 files) -> detected",
    api: { files: [...Array.from({ length: 100 }, (_, i) => file(`other/${i}.md`)), file(SNAPSHOT)] },
    env: env(OWNER),
    expectOk: false,
  },
  {
    name: "9th-review repro: weakening sentences in harness and snapshot, no owner approval -> fail",
    api: { files: CHANGED, reviews: [review(AUTHOR, "APPROVED")] },
    env: env(OWNER),
    expectOk: false,
  },
];

const failures = [];
for (const c of cases) {
  let result;
  try {
    result = await runCheck({ env: c.env, api: fakeApi(c.api) });
  } catch (e) {
    failures.push(`${c.name}: 예외 ${e.message}`);
    continue;
  }
  if (result.ok !== c.expectOk) {
    failures.push(`${c.name}: expected ok=${c.expectOk}, got ok=${result.ok}\n${result.message}`);
  } else if (c.mustMention && !result.message.includes(c.mustMention)) {
    failures.push(`${c.name}: message lacks "${c.mustMention}"\n${result.message}`);
  } else {
    console.log(`ok - ${c.name}`);
  }
}

if (failures.length > 0) {
  console.error("test-rules-snapshot-approval failed:");
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log("test-rules-snapshot-approval passed");
