#!/usr/bin/env node
// CI gate: a PR that touches a protected path (the rules snapshot, this check, its
// workflow, the contract test) needs an Owner approval on the PR head.
//
// - No protected path touched -> pass (no review calls).
// - Protected path touched -> pass only if the latest decisive review of at least one
//   Owner login (repository variable RULES_OWNER_LOGINS, comma-separated) is APPROVED
//   on the current PR head SHA. PR author approvals never count.
// - RULES_OWNER_LOGINS empty or unset -> fail (fail-closed).
//
// Runs from the BASE branch via pull_request_target. PR code is never checked out
// or executed; this script only reads PR metadata through the GitHub API.
//
// Limit: a red check does not block merge by itself. The merge gate (all CI green)
// enforces it, and branch protection should require this check where available.
// pull_request_target uses the workflow on the base branch, so this gate only
// activates for PRs after the workflow itself is merged to master.
//
// Usage (CI): GITHUB_TOKEN, GITHUB_REPOSITORY, PR_NUMBER, RULES_OWNER_LOGINS
import path from "node:path";
import { fileURLToPath } from "node:url";

export const SNAPSHOT_PATH = "scripts/fixtures/git-rules-section.snapshot.md";
// Changing any of these requires Owner approval, because they define or enforce the rule snapshot.
// RPL-264: config/review-policy.json 은 통합 브랜치·ADVISORY 등급을 정하는 보호 정책이다. 이 파일만 바꾼 PR 도
// Owner 승인 없이 병합되지 않도록 넣는다(이전에는 등급 하한 검사만 걸려 정책 완화 PR 이 Owner 승인 없이 통과할 수 있었다).
export const PROTECTED_PATHS = [
  SNAPSHOT_PATH,
  "scripts/ci/check-rules-snapshot-approval.mjs",
  ".github/workflows/rules-snapshot-owner-approval.yml",
  // RPL-264: pull_request 쪽 검사 워크플로는 PR head 정의로 실행된다. 목록에 없으면 PR 이 자기 검사를 끌 수 있다.
  ".github/workflows/rules-snapshot-owner-approval-pr.yml",
  "scripts/test-git-rules-contract.mjs",
  "config/review-policy.json",
];
const DECISIVE_STATES = new Set(["APPROVED", "CHANGES_REQUESTED", "DISMISSED"]);
const LOGIN_RE = /^[a-z0-9](?:[a-z0-9-]{0,38})$/;
const PER_PAGE = 100;
const MAX_PAGES = 100;

// Parses "a, B ,c" -> ["a", "b", "c"]. Returns { logins, invalid }.
export function parseOwnerLogins(raw) {
  const entries = String(raw ?? "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  const invalid = entries.filter((e) => !LOGIN_RE.test(e));
  return { logins: [...new Set(entries)], invalid };
}

// Protected paths touched by the PR (added, modified, removed, or renamed away from).
export function protectedChanges(files) {
  const hit = new Set();
  for (const f of files) {
    for (const p of PROTECTED_PATHS) {
      if (f.filename === p || f.previous_filename === p) hit.add(p);
    }
  }
  return [...hit];
}

// Pure decision. `reviews` is in GitHub's chronological order.
export function evaluateApproval({ files, reviews, headSha, prAuthor, ownerLogins, invalidOwners = [] }) {
  const touched = protectedChanges(files);
  if (touched.length === 0) {
    return { ok: true, message: "보호 대상 파일이 바뀌지 않아 Owner 승인 검사를 건너뛴다." };
  }
  if (invalidOwners.length > 0) {
    return fail([`RULES_OWNER_LOGINS에 잘못된 로그인이 있다: ${invalidOwners.join(", ")}`]);
  }
  if (ownerLogins.length === 0) {
    return fail([
      `보호 대상(${touched.join(", ")})이 바뀌었지만 RULES_OWNER_LOGINS 저장소 변수가 비어 있다 (fail-closed).`,
      "Owner가 저장소 Settings > Secrets and variables > Actions > Variables 에 Owner 로그인을 쉼표로 구분해 설정해야 한다.",
    ]);
  }
  const author = String(prAuthor ?? "").toLowerCase();
  // Latest decisive review per owner login.
  const latest = new Map();
  for (const r of reviews) {
    const login = String(r.user?.login ?? "").toLowerCase();
    if (!ownerLogins.includes(login)) continue;
    if (!DECISIVE_STATES.has(r.state)) continue;
    latest.set(login, r);
  }
  const approvedOwner = ownerLogins.find((login) => {
    const r = latest.get(login);
    return login !== author && r?.state === "APPROVED" && r.commit_id === headSha;
  });
  if (approvedOwner) {
    return { ok: true, message: `보호 대상 변경을 Owner(${approvedOwner})가 head ${headSha}에 승인했다.` };
  }
  const reasons = [
    `보호 대상(${touched.join(", ")})이 바뀌었지만 head SHA(${headSha})에 대한 Owner 승인이 없다.`,
    "Owner가 이 head에 APPROVED 리뷰를 남겨야 한다. 새 커밋을 push하면 이전 승인은 무효다.",
  ];
  for (const login of ownerLogins) {
    const r = latest.get(login);
    if (!r) continue;
    const short = r.commit_id ? String(r.commit_id).slice(0, 12) : "unknown";
    let note = "";
    if (login === author) note = " (PR 작성자 본인 승인은 인정하지 않는다)";
    else if (r.state === "APPROVED" && r.commit_id !== headSha) note = " (이전 커밋에 대한 승인이라 무효다, 재승인 필요)";
    reasons.push(`  - ${login}: ${r.state} @ ${short}${note}`);
  }
  return fail(reasons);
}

function fail(reasons) {
  return { ok: false, message: reasons.join("\n") };
}

// Paginates a list endpoint with per_page=100 until a short page.
async function listAll(api, route) {
  const rows = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const sep = route.includes("?") ? "&" : "?";
    const batch = await api(`${route}${sep}per_page=${PER_PAGE}&page=${page}`);
    rows.push(...batch);
    if (batch.length < PER_PAGE) return rows;
  }
  throw new Error(`페이지 수 상한(${MAX_PAGES})을 넘었다: ${route}`);
}

// env: GITHUB_REPOSITORY, PR_NUMBER, RULES_OWNER_LOGINS. api(route) -> parsed JSON.
export async function runCheck({ env, api }) {
  const repo = env.GITHUB_REPOSITORY;
  const prNumber = env.PR_NUMBER;
  if (!repo || !prNumber) throw new Error("GITHUB_REPOSITORY와 PR_NUMBER가 필요하다");
  const files = await listAll(api, `/repos/${repo}/pulls/${prNumber}/files`);
  if (protectedChanges(files).length === 0) {
    return evaluateApproval({ files, reviews: [], headSha: "", prAuthor: "", ownerLogins: [] });
  }
  const pr = await api(`/repos/${repo}/pulls/${prNumber}`);
  const reviews = await listAll(api, `/repos/${repo}/pulls/${prNumber}/reviews`);
  const { logins, invalid } = parseOwnerLogins(env.RULES_OWNER_LOGINS);
  return evaluateApproval({
    files,
    reviews,
    headSha: pr.head.sha,
    prAuthor: pr.user.login,
    ownerLogins: logins,
    invalidOwners: invalid,
  });
}

function githubApi(token) {
  return async (route) => {
    const res = await fetch(`https://api.github.com${route}`, {
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${token}`,
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "rules-snapshot-approval-check",
      },
    });
    if (!res.ok) throw new Error(`GitHub API ${res.status} for ${route.split("?")[0]}`);
    return res.json();
  };
}

const isMain = process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    const result = await runCheck({ env: process.env, api: githubApi(process.env.GITHUB_TOKEN ?? "") });
    console.log(result.ok ? result.message : `rules-snapshot-owner-approval failed:\n${result.message}`);
    process.exit(result.ok ? 0 : 1);
  } catch (e) {
    console.error(`rules-snapshot-owner-approval error: ${e.message}`);
    process.exit(1);
  }
}
