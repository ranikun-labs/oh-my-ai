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

// RPL-475: model-policy files are protected too (approval SHA and install gate live there).
const MODEL_POLICY_PATHS = [
  "scripts/lib/model-policy.mjs",
  "scripts/model-policy.mjs",
  "scripts/cloud-setup-model-policy.sh",
  "scripts/test-model-policy.mjs",
];
for (const p of MODEL_POLICY_PATHS) {
  cases.push({
    name: `${p} changed, no approval -> fail`,
    api: { files: [file(p)] },
    env: env(OWNER),
    expectOk: false,
    mustMention: p,
  });
  cases.push({
    name: `${p} renamed away, no approval -> fail`,
    api: { files: [{ filename: "scripts/x.mjs", previous_filename: p, status: "renamed" }] },
    env: env(OWNER),
    expectOk: false,
  });
  cases.push({
    name: `${p} changed, owner approval on head -> pass`,
    api: { files: [file(p)], reviews: [review(OWNER, "APPROVED")] },
    env: env(OWNER),
    expectOk: true,
  });
}
// RPL-475 scope (Owner D1, 2026-12-10): the review policy file is protected as well. Content is not changed here.
cases.push({
  name: "config/review-policy.json changed, no approval -> fail",
  api: { files: [file("config/review-policy.json")] },
  env: env(OWNER),
  expectOk: false,
  mustMention: "config/review-policy.json",
});
cases.push({
  name: "config/review-policy.json renamed away, no approval -> fail",
  api: { files: [{ filename: "scripts/x.mjs", previous_filename: "config/review-policy.json", status: "renamed" }] },
  env: env(OWNER),
  expectOk: false,
});
cases.push({
  name: "config/review-policy.json changed, owner approval on head -> pass",
  api: { files: [file("config/review-policy.json")], reviews: [review(OWNER, "APPROVED")] },
  env: env(OWNER),
  expectOk: true,
});
cases.push({
  name: "non-protected sibling of model-policy (scripts/lib/model-policy-helpers.mjs) -> pass",
  api: { files: [file("scripts/lib/model-policy-helpers.mjs")] },
  env: env(OWNER),
  expectOk: true,
});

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
