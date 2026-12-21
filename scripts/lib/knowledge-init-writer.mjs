// RPL-506 B단계: knowledge_init 쓰기 순서 로직. 실제 GitHub 클라이언트는 만들지 않는다.
// 주입받은 client 객체의 메서드만 부른다. 부를 수 있는 메서드는 WRITE_CLIENT_METHODS 상수로 고정하고, 목록 밖 호출은 throw 한다.
// 설계: docs/architecture/knowledge-mcp-tools.md §5.2(멱등·레포당 PR 1개·422 재사용 금지 기본), 제안 RPL-506 §2 충돌·재사용 규칙.
//
// 쓰기 순서(고정):
//  (a) 같은 레포에 열린 knowledge-init/ PR이 있으면 existing_pr. 새 ref를 만들지 않는다.
//  (b) 기준 커밋 → blob → tree → commit을 만든 뒤 ref 생성을 시도한다.
//  (c) ref 생성이 422(이미 존재)면 그 값을 믿지 않는다. ref를 읽어 아래를 모두 확인할 때만 재사용해 PR만 만든다.
//      - ref 이름이 refs/heads/knowledge-init/<branch>와 정확히 같다
//      - ref가 가리키는 커밋의 부모가 계획의 source_revision 하나다
//      - 커밋 메시지의 plan_hash가 이번 계획의 plan_hash와 같다
//      - 커밋의 tree SHA가 이번에 만든 tree SHA와 같다(내용 일치)
//      하나라도 어긋나면 ref_conflict로 멈춘다. PATCH·force·삭제는 하지 않는다.
//  (d) 기본 브랜치·기존 브랜치에 쓰는 호출, 병합 호출은 없다. PR의 base는 호출자가 준 기본 브랜치 이름이다.
//
// 결과 상태: created | existing_pr | ref_conflict | outcome_unknown.
// 기록: 주어진 log 배열에 {method, args}만 남긴다(토큰·응답 본문은 넣지 않는다).
import crypto from "node:crypto";
import { BRANCH_PREFIX, initBranchName, isSafeRelPath } from "./knowledge-init-contract.mjs";

// writer가 client에 부를 수 있는 메서드. 이 밖의 이름은 invokeAllowed가 거부한다.
export const WRITE_CLIENT_METHODS = Object.freeze([
  "listOpenPulls", "getRef", "getCommit", "createBlob", "createTree", "createCommit", "createRef", "createPull",
]);
const BASE_RE = /^[A-Za-z0-9._\/-]{1,100}$/;
const SHA40_RE = /^[0-9a-f]{40}$/;
const PLAN_HASH_LINE_RE = /^plan_hash: ([0-9a-f]{12,64})$/m;

/** 허용 목록 검사 후 client 메서드를 부른다. 목록 밖 이름이면 호출 전에 throw 한다. */
export function invokeAllowed(client, name, args, log) {
  if (!WRITE_CLIENT_METHODS.includes(name)) throw new Error(`knowledge-init writer: method not allowlisted: ${name}`);
  if (typeof client?.[name] !== "function") throw new Error(`knowledge-init writer: client lacks ${name}`);
  log?.push({ method: name, args });
  return client[name](args);
}

const sha256Text = content => crypto.createHash("sha256").update(content, "utf8").digest("hex");

/** 응답 계약 객체의 create 항목과 주입된 본문이 같은지 확인한다. 어긋나면 쓰기 전에 throw 한다. */
function assertCreatesMatchPlan(plan, creates) {
  const planCreates = plan.actions.filter(a => a.kind === "create");
  if (planCreates.length !== creates.length) throw new Error("knowledge-init writer: creates do not match plan");
  const byPath = new Map(creates.map(c => [c.path, c]));
  if (byPath.size !== creates.length) throw new Error("knowledge-init writer: duplicate create path");
  for (const action of planCreates) {
    const c = byPath.get(action.path);
    if (!c || typeof c.content !== "string") throw new Error("knowledge-init writer: create content missing");
    if (sha256Text(c.content) !== action.content_sha256) throw new Error("knowledge-init writer: content hash mismatch");
    if (!isSafeRelPath(c.path)) throw new Error("knowledge-init writer: unsafe path");
  }
}

function buildCommitMessage(plan) {
  return [
    "knowledge-init: 외부 저장소 정본 초기화 계획 적용",
    "",
    `plan_hash: ${plan.plan_hash}`,
    `source_revision: ${plan.source_revision}`,
  ].join("\n");
}

const summarizePr = pr => ({ number: pr.number, url: pr.html_url ?? null });
const outcome = (status, fields) => ({ status, branch: null, pr: null, reused_ref: false, reason: null, ...fields });

/**
 * 계획을 실제 쓰기로 옮긴다(주입된 client로만). 반환: { status, branch, pr, reused_ref, reason }.
 * plan: planToResponse 결과. creates: [{path, content}]는 plan의 create 항목과 정확히 같아야 한다.
 * base: 레포 기본 브랜치 이름(호출자가 레포 설정에서 준다). 이 브랜치에는 쓰지 않는다.
 */
export async function writeInitPlan({ plan, creates, client, base, log = [] }) {
  if (typeof base !== "string" || !BASE_RE.test(base) || base.startsWith(BRANCH_PREFIX)) {
    throw new TypeError("knowledge-init writer: invalid base branch");
  }
  assertCreatesMatchPlan(plan, creates);
  const branch = initBranchName(plan.source_revision, plan.plan_hash);
  const fullRef = `refs/heads/${branch}`;
  const call = (name, args) => invokeAllowed(client, name, args, log);

  // (a) 열린 knowledge-init/ PR이 있으면 새 ref를 만들지 않는다(레포당 PR 1개).
  const existing = await findOpenInitPr(call);
  if (existing) return outcome("existing_pr", { branch, pr: summarizePr(existing) });

  // (b) 기준 커밋 확인 → blob → tree → commit을 만든다. 객체는 고아가 될 수 있지만 브랜치·PR은 아직 없다.
  const baseCommit = await call("getCommit", { sha: plan.source_revision });
  if (!baseCommit || baseCommit.sha !== plan.source_revision || !baseCommit.tree?.sha) {
    throw new Error("knowledge-init writer: source revision unavailable");
  }
  const blobs = [];
  for (const c of creates) blobs.push(await call("createBlob", { content: c.content }));
  const entries = creates.map((c, i) => ({ path: c.path, mode: "100644", type: "blob", sha: blobs[i].sha }));
  const tree = await call("createTree", { base_tree: baseCommit.tree.sha, entries });
  const commit = await call("createCommit", { message: buildCommitMessage(plan), tree: tree.sha, parents: [plan.source_revision] });

  let ref;
  try {
    ref = await call("createRef", { ref: fullRef, sha: commit.sha });
  } catch (e) {
    if (e?.status !== 422) return outcome("outcome_unknown", { branch, reason: "create_ref_failed" });
    // (c) 422: 이미 존재한다는 응답만 믿지 않는다. 기존 ref를 읽어 소유권과 내용을 확인한다.
    return reuseExistingRef({ call, plan, branch, fullRef, treeSha: tree.sha, base });
  }
  if (!ref || ref.ref !== fullRef) return outcome("outcome_unknown", { branch, reason: "create_ref_unexpected" });
  return openPull({ call, branch, base, plan });
}

async function findOpenInitPr(call) {
  const pulls = await call("listOpenPulls", { head_prefix: BRANCH_PREFIX });
  const open = (Array.isArray(pulls) ? pulls : []).filter(p => typeof p?.head?.ref === "string" && p.head.ref.startsWith(BRANCH_PREFIX));
  return open[0] ?? null;
}

async function reuseExistingRef({ call, plan, branch, fullRef, treeSha, base }) {
  let ref;
  try {
    ref = await call("getRef", { ref: fullRef });
  } catch {
    return outcome("outcome_unknown", { branch, reason: "ref_lookup_failed" });
  }
  if (!ref || ref.ref !== fullRef || !ref.ref.startsWith(`refs/heads/${BRANCH_PREFIX}`)) {
    return outcome("ref_conflict", { branch, reason: "ref_name_mismatch" });
  }
  if (ref.object?.type !== "commit" || !SHA40_RE.test(ref.object?.sha ?? "")) {
    return outcome("ref_conflict", { branch, reason: "ref_not_commit" });
  }
  let existing;
  try {
    existing = await call("getCommit", { sha: ref.object.sha });
  } catch {
    return outcome("outcome_unknown", { branch, reason: "commit_lookup_failed" });
  }
  if (!existing || !Array.isArray(existing.parents) || existing.parents.length !== 1 || existing.parents[0]?.sha !== plan.source_revision) {
    return outcome("ref_conflict", { branch, reason: "parent_mismatch" });
  }
  const hashLine = PLAN_HASH_LINE_RE.exec(existing.message ?? "");
  if (!hashLine || hashLine[1] !== plan.plan_hash) {
    return outcome("ref_conflict", { branch, reason: "plan_hash_mismatch" });
  }
  if (existing.tree?.sha !== treeSha) {
    return outcome("ref_conflict", { branch, reason: "content_mismatch" });
  }
  // 확인 통과: 이 ref를 재사용해 PR만 만든다. ref는 건드리지 않는다.
  return openPull({ call, branch, base, plan, reusedRef: true });
}

async function openPull({ call, branch, base, plan, reusedRef = false }) {
  const title = `knowledge: 정본 초기화 계획 적용 (${branch})`;
  const body = [
    "외부 저장소 정본 초기화 계획을 적용하는 PR이다. 기본 브랜치에 직접 쓰지 않는다.",
    "",
    `- 계획 해시: ${plan.plan_hash}`,
    `- 기준 커밋: ${plan.source_revision}`,
    `- 생성 ${plan.counts.create}건 · 기존 유지 ${plan.counts.exists}건 · 수동 확인 ${plan.counts.manual}건`,
  ].join("\n");
  try {
    const pr = await call("createPull", { head: branch, base, title, body });
    return outcome("created", { branch, pr: summarizePr(pr), reused_ref: reusedRef });
  } catch (e) {
    if (e?.status === 422) {
      // 다른 실행이 방금 PR을 만들었을 수 있다. 다시 확인한다.
      const again = await findOpenInitPr(call);
      if (again) return outcome("existing_pr", { branch, pr: summarizePr(again), reused_ref: reusedRef });
    }
    return outcome("outcome_unknown", { branch, reused_ref: reusedRef, reason: "create_pull_failed" });
  }
}
