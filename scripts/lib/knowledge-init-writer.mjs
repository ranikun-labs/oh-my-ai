// RPL-506 B단계: knowledge_init 쓰기 순서 로직. 실제 GitHub 클라이언트는 만들지 않는다.
// 주입받은 client 객체의 메서드만 부른다. 부를 수 있는 메서드는 WRITE_CLIENT_METHODS 상수로 고정하고, 목록 밖 호출은 throw 한다.
// 설계: docs/architecture/knowledge-mcp-tools.md §5.2(멱등·레포당 PR 1개·422 재사용 금지 기본), 제안 RPL-506 §2 충돌·재사용 규칙.
//
// 실행 전 검사(GitHub 호출 0회): base 이름, 잠금 client·대상 레포·App actor id, plan 재검사(경로·상한·plan_hash 재계산), creates 일치.
// 잠금: 주입된 잠금 client로 레포 하나를 잡은 뒤에만 쓴다(knowledge-init-lock.mjs). 잠금 실패 in_progress, 저장소 오류 not_started(쓰기 0).
//      모든 쓰기 호출 직전에 잠금 보유를 확인한다. 잃었으면 이후 쓰기를 멈춘다. ref를 만든 뒤면 outcome_unknown.
//      outcome_unknown이면 잠금을 풀지 않고 만료에 맡긴다(진행 중 요청이 남아 있을 수 있어 바로 풀면 다른 실행과 겹친다).
//
// 쓰기 순서(고정):
//  (a) 같은 레포의 열린 PR 중 head가 knowledge-init/로 시작하는 것이 있으면 소유권을 검사한다.
//      소유 확인(fork 아님·base가 대상 레포 기본 브랜치·head 이름 규칙·작성자 App id·head 커밋이 아래 (c) 규칙 통과)일 때만 existing_pr.
//      하나라도 어긋나거나 2개 이상이면 ref_conflict. 남의 PR을 닫거나 고치지 않는다. 새 ref는 만들지 않는다(레포당 열린 PR 1개).
//  (b) 기준 커밋 → blob → tree → commit을 만든 뒤 ref 생성을 시도한다. ref 응답의 이름과 SHA가 요청과 다르면 PR 없이 outcome_unknown.
//  (c) ref 생성이 422(이미 존재)면 그 값을 믿지 않는다. ref를 읽어 아래를 모두 확인할 때만 재사용해 PR만 만든다.
//      - ref 이름이 refs/heads/knowledge-init/<branch>와 정확히 같다
//      - ref가 가리키는 커밋의 부모가 계획의 source_revision 하나다
//      - 커밋 메시지의 plan_hash가 이번 계획의 plan_hash와 같다
//      - 커밋의 tree SHA가 이번에 만든 tree SHA와 같다(내용 일치)
//      하나라도 어긋나면 ref_conflict로 멈춘다. PATCH·force·삭제는 하지 않는다.
//  (d) 기본 브랜치·기존 브랜치에 쓰는 호출, 병합 호출은 없다. PR의 base는 호출자가 준 기본 브랜치 이름이다.
//
// 결과 상태: created | existing_pr | ref_conflict | outcome_unknown | in_progress | not_started.
//   not_started는 ref를 만들기 전에 멈춘 것(쓰기가 있어도 브랜치·PR 없음, 재시도 안전). in_progress는 다른 실행이 잠금을 잡고 있음.
// 기록: 주어진 log 배열에 {method, args}만 남긴다(토큰·응답 본문은 넣지 않는다).
import crypto from "node:crypto";
import {
  ACTION_KINDS, ACTION_MAX_ITEMS, BRANCH_PREFIX, CREATE_MAX_TOTAL_BYTES, NOTE_MAX_LENGTH,
  computePlanHash, initBranchName, isSafeCreatePath, isSafeRelPath,
} from "./knowledge-init-contract.mjs";
import { DEFAULT_LOCK_TTL_MS, assertLockClient, repoLockKey } from "./knowledge-init-lock.mjs";

// writer가 client에 부를 수 있는 메서드. 이 밖의 이름은 invokeAllowed가 거부한다. 읽기 3개 + 객체·ref·PR 쓰기 5개.
export const WRITE_CLIENT_METHODS = Object.freeze([
  "listOpenPulls", "getRef", "getCommit", "createBlob", "createTree", "createCommit", "createRef", "createPull",
]);
const WRITE_METHODS = new Set(["createBlob", "createTree", "createCommit", "createRef", "createPull"]);
const BASE_RE = /^[A-Za-z0-9._\/-]{1,100}$/;
const SHA40_RE = /^[0-9a-f]{40}$/;
const SHA64_RE = /^[0-9a-f]{64}$/;
const PLAN_HASH_LINE_RE = /^plan_hash: ([0-9a-f]{12,64})$/m;
// 우리 브랜치 이름 형식(initBranchName 결과와 같은 모양). 이름만 맞고 내용이 틀리면 아래 커밋 검사가 막는다.
const OUR_BRANCH_RE = /^knowledge-init\/[0-9a-f]{7}-[0-9a-f]{12}$/;

/** 검사 실패 코드. 쓰기 전에 던지는 것은 항상 이 클래스다. code 값은 고정 문자열이다. */
export class KnowledgeInitRefused extends Error {
  constructor(code) {
    super(`knowledge-init writer refused: ${code}`);
    this.name = "KnowledgeInitRefused";
    this.code = code;
  }
}
const refuse = code => new KnowledgeInitRefused(code);

// 잠금을 잃었다는 내부 신호. 쓰기 직전 확인에서만 던지고, writeInitPlan이 결과 상태로 바꾼다.
class LockLost extends Error {}

/** 허용 목록 검사 후 client 메서드를 부른다. 목록 밖 이름이면 호출 전에 throw 한다. */
export function invokeAllowed(client, name, args, log) {
  if (!WRITE_CLIENT_METHODS.includes(name)) throw new Error(`knowledge-init writer: method not allowlisted: ${name}`);
  if (typeof client?.[name] !== "function") throw new Error(`knowledge-init writer: client lacks ${name}`);
  log?.push({ method: name, args });
  return client[name](args);
}

const sha256Text = content => crypto.createHash("sha256").update(content, "utf8").digest("hex");

/** plan 응답 객체 자체를 다시 검사한다. 호출자가 직접 만든 plan도 같은 규칙을 탄다. 본문·위험 경로·상한·plan_hash를 본다. */
function assertPlanSafe(plan) {
  if (!plan || typeof plan !== "object" || !Array.isArray(plan.actions)) throw refuse("plan_invalid");
  if (plan.actions.length > ACTION_MAX_ITEMS) throw refuse("limit_actions");
  let createBytes = 0;
  for (const a of plan.actions) {
    if (!a || typeof a !== "object" || !ACTION_KINDS.includes(a.kind)) throw refuse("plan_invalid");
    if (Object.prototype.hasOwnProperty.call(a, "content")) throw refuse("plan_has_body");
    if (typeof a.note !== "string" || a.note.length > NOTE_MAX_LENGTH) throw refuse("plan_invalid");
    if (a.kind === "create") {
      if (!isSafeCreatePath(a.path)) throw refuse("unsafe_path");
      if (!SHA64_RE.test(a.content_sha256 ?? "") || !Number.isSafeInteger(a.content_bytes) || a.content_bytes < 0) throw refuse("plan_invalid");
      createBytes += a.content_bytes;
    } else if (!isSafeRelPath(a.path)) {
      throw refuse("unsafe_path");
    }
  }
  if (createBytes > CREATE_MAX_TOTAL_BYTES) throw refuse("limit_bytes");
  let recomputed;
  try {
    recomputed = computePlanHash(plan.actions);
  } catch {
    throw refuse("plan_invalid");
  }
  // F3: 쓰기 전에 plan 내용으로 plan_hash를 다시 계산한다. 응답에 적힌 해시를 그대로 믿지 않는다.
  if (recomputed !== plan.plan_hash) throw refuse("plan_hash_mismatch");
}

/** 응답 계약 객체의 create 항목과 주입된 본문이 같은지 확인한다. 어긋나면 쓰기 전에 throw 한다. */
function assertCreatesMatchPlan(plan, creates) {
  if (!Array.isArray(creates)) throw new TypeError("knowledge-init writer: creates must be an array");
  const planCreates = plan.actions.filter(a => a.kind === "create");
  if (planCreates.length !== creates.length) throw new Error("knowledge-init writer: creates do not match plan");
  const byPath = new Map(creates.map(c => [c.path, c]));
  if (byPath.size !== creates.length) throw new Error("knowledge-init writer: duplicate create path");
  for (const action of planCreates) {
    const c = byPath.get(action.path);
    if (!c || typeof c.content !== "string") throw new Error("knowledge-init writer: create content missing");
    if (sha256Text(c.content) !== action.content_sha256) throw new Error("knowledge-init writer: content hash mismatch");
    if (Buffer.byteLength(c.content, "utf8") !== action.content_bytes) throw new Error("knowledge-init writer: content bytes mismatch");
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
 * 계획을 실제 쓰기로 옮긴다(주입된 client와 잠금 client로만). 반환: { status, branch, pr, reused_ref, reason }.
 * plan: planToResponse 결과. creates: [{path, content}]는 plan의 create 항목과 정확히 같아야 한다.
 * base: 레포 기본 브랜치 이름(호출자가 레포 설정에서 준다). 이 브랜치에는 쓰지 않는다.
 * target: {owner, name}. 잠금 키와 PR 소유 검사(fork 여부)에 쓴다. 대소문자는 무시한다.
 * actorId: 우리 GitHub App의 사용자 id(정수). 이 값과 다른 작성자의 PR은 우리 것으로 보지 않는다. 없으면 실행을 거부한다.
 * lock: 잠금 client(knowledge-init-lock.mjs 계약). 없으면 쓰기 전에 throw 한다.
 */
export async function writeInitPlan({ plan, creates, client, base, target, actorId, lock, ttlMs = DEFAULT_LOCK_TTL_MS, log = [] }) {
  if (typeof base !== "string" || !BASE_RE.test(base) || base.startsWith(BRANCH_PREFIX)) {
    throw new TypeError("knowledge-init writer: invalid base branch");
  }
  const repoKey = repoLockKey(target);
  if (!Number.isSafeInteger(actorId) || actorId <= 0) throw new TypeError("knowledge-init writer: actorId required");
  assertLockClient(lock);
  if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0) throw new TypeError("knowledge-init writer: invalid ttl");
  assertPlanSafe(plan);
  assertCreatesMatchPlan(plan, creates);
  const branch = initBranchName(plan.source_revision, plan.plan_hash);

  // 잠금 획득. 실패하면 쓰기 0건.
  let lease;
  try {
    lease = await lock.acquire(repoKey, { ttlMs });
  } catch {
    return outcome("not_started", { branch, reason: "lock_store_error" });
  }
  if (lease?.acquired !== true) return outcome("in_progress", { branch, reason: "lock_held" });
  if (!Number.isSafeInteger(lease.token)) return outcome("not_started", { branch, reason: "lock_store_error" });
  const token = lease.token;

  const state = { refAttempted: false };
  const assertStillHeld = async () => {
    let held = false;
    try {
      held = (await lock.assertHeld(repoKey, token)) === true;
    } catch {
      held = false;
    }
    if (!held) throw new LockLost();
  };
  // 쓰기 호출 직전마다 잠금을 확인한다. 읽기 호출은 확인하지 않는다.
  const call = async (name, args) => {
    if (WRITE_METHODS.has(name)) await assertStillHeld();
    if (name === "createRef") state.refAttempted = true;
    return invokeAllowed(client, name, args, log);
  };
  const ctx = {
    plan, creates, base, branch, fullName: `${target.owner}/${target.name}`.toLowerCase(), actorId, call, state,
  };

  let result;
  try {
    result = await runLocked(ctx);
  } catch (e) {
    if (e instanceof LockLost) {
      result = state.refAttempted
        ? outcome("outcome_unknown", { branch, reason: "lock_lost_after_ref" })
        : outcome("not_started", { branch, reason: "lock_lost" });
    } else if (e instanceof KnowledgeInitRefused) {
      result = state.refAttempted ? outcome("outcome_unknown", { branch, reason: e.code }) : outcome("not_started", { branch, reason: e.code });
    } else {
      result = state.refAttempted
        ? outcome("outcome_unknown", { branch, reason: "write_failed_after_ref" })
        : outcome("not_started", { branch, reason: "write_failed" });
    }
  }
  // 결과가 확정된 경우에만 푼다. outcome_unknown은 만료에 맡긴다.
  if (result.status !== "outcome_unknown") {
    try {
      await lock.release(repoKey, token);
    } catch {
      // 해제 실패는 만료로 정리된다. 결과는 바꾸지 않는다.
    }
  }
  return result;
}

async function runLocked(ctx) {
  const { call, branch, plan, fullName } = ctx;
  const listed = await listInitCandidates(call, fullName);
  if (listed.incomplete) return outcome("not_started", { branch, reason: listed.incomplete });
  if (listed.candidates.length > 0) return reviewCandidates(ctx, listed.candidates);

  const baseCommit = await readBaseCommit(ctx);
  const tree = await buildTree(ctx, baseCommit);
  const commit = await call("createCommit", { message: buildCommitMessage(plan), tree: tree.sha, parents: [plan.source_revision] });
  if (!commit || !SHA40_RE.test(commit.sha ?? "")) throw refuse("object_unexpected");

  const fullRef = `refs/heads/${branch}`;
  let ref;
  try {
    ref = await call("createRef", { ref: fullRef, sha: commit.sha });
  } catch (e) {
    if (e instanceof LockLost) throw e;
    if (e?.status !== 422) return outcome("outcome_unknown", { branch, reason: "create_ref_failed" });
    // (c) 422: 이미 존재한다는 응답만 믿지 않는다. 기존 ref를 읽어 소유권과 내용을 확인한다.
    return reuseExistingRef({ ...ctx, fullRef, treeSha: tree.sha });
  }
  // 응답이 요청한 ref 이름과 커밋 SHA가 같아야 한다. 아니면 PR 없이 멈춘다(재시도 없음).
  if (!ref || ref.ref !== fullRef || ref.object?.sha !== commit.sha) {
    return outcome("outcome_unknown", { branch, reason: "create_ref_unexpected" });
  }
  return openPull(ctx, { reusedRef: false, expectedSha: commit.sha });
}

/**
 * 열린 PR 목록에서 후보(head가 knowledge-init/로 시작)를 고른다. null이면 목록이 불완전하다(쓰기 금지).
 * 계약(client.listOpenPulls): 반환은 { items, complete: true }다.
 * 요구 조건(client 구현 측): GitHub 목록은 페이지로 나뉘고 head 접두사 필터가 없다. client는 전 페이지를 모두 읽어
 * 전체 열린 PR을 items로 넘겨야 한다. 일부만 읽었으면 complete를 true로 두면 안 된다(RPL-284 구현 PR에서 확인).
 * 접두사가 맞는 항목 판정(이름은 대소문자 무시, 올바른 owner/repo 형식일 때만 이름으로 인정):
 *   (1) base 레포가 대상과 같아야 한다. 없거나 다르면 목록을 믿을 수 없다(예: 레포 이름 변경 후 옛 설정) → list_base_mismatch.
 *   (2) head 레포 이름이 올바른 형식이고 base와 다를 때만 fork로 보고 후보에서 뺀다.
 *       없음·빈 문자열·형식 오류는 "모름"이므로 후보로 남겨 막는다(fail-closed).
 * 반환: { candidates } 또는 { incomplete: 사유 코드 }. 사유가 있으면 쓰기 금지.
 */
async function listInitCandidates(call, fullName) {
  const listing = await call("listOpenPulls", { head_prefix: BRANCH_PREFIX });
  if (!listing || listing.complete !== true || !Array.isArray(listing.items)) return { incomplete: "list_incomplete" };
  const candidates = [];
  for (const p of listing.items) {
    if (!p || typeof p !== "object" || !p.head || typeof p.head !== "object" || typeof p.head.ref !== "string") {
      return { incomplete: "list_incomplete" };
    }
    if (!p.head.ref.startsWith(BRANCH_PREFIX)) continue;
    if (repoNameOf(p.base?.repo) !== fullName) return { incomplete: "list_base_mismatch" };
    const headName = repoNameOf(p.head.repo);
    if (headName !== null && headName !== fullName) continue;
    candidates.push(p);
  }
  return { candidates };
}

const REPO_NAME_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
/** 레포 객체에서 owner/repo 이름을 소문자로 읽는다. 없거나 형식이 맞지 않으면 null(모름). */
function repoNameOf(repo) {
  const name = repo?.full_name;
  return typeof name === "string" && REPO_NAME_RE.test(name) ? name.toLowerCase() : null;
}

async function readBaseCommit({ call, plan }) {
  let baseCommit;
  try {
    baseCommit = await call("getCommit", { sha: plan.source_revision });
  } catch (e) {
    if (e instanceof LockLost) throw e;
    throw refuse("source_unavailable");
  }
  if (!baseCommit || baseCommit.sha !== plan.source_revision || !baseCommit.tree?.sha) throw refuse("source_unavailable");
  return baseCommit;
}

/** blob들과 tree를 만든다(객체만, ref와 PR은 아님). 같은 내용이면 같은 SHA가 나온다(내용 주소). */
async function buildTree({ call, creates }, baseCommit) {
  const blobs = [];
  for (const c of creates) {
    const blob = await call("createBlob", { content: c.content });
    if (!SHA40_RE.test(blob?.sha ?? "")) throw refuse("object_unexpected");
    blobs.push(blob);
  }
  const entries = creates.map((c, i) => ({ path: c.path, mode: "100644", type: "blob", sha: blobs[i].sha }));
  const tree = await call("createTree", { base_tree: baseCommit.tree.sha, entries });
  if (!SHA40_RE.test(tree?.sha ?? "")) throw refuse("object_unexpected");
  return tree;
}

/**
 * PR 한 개가 우리 것인지 판정한다. 통과하면 null, 아니면 고정 사유 코드.
 * 필드가 없거나 모르면 신뢰하지 않는다(fail-closed). 이 함수는 호출을 하지 않는다.
 */
export function pullOwnershipReason(pr, { fullName, base, actorId }) {
  const lower = v => (typeof v === "string" ? v.toLowerCase() : null);
  if (lower(pr?.head?.repo?.full_name) !== fullName) return "foreign_pr_fork";
  if (lower(pr?.base?.repo?.full_name) !== fullName || pr?.base?.ref !== base) return "foreign_pr_base";
  if (typeof pr?.head?.ref !== "string" || !OUR_BRANCH_RE.test(pr.head.ref)) return "foreign_pr_branch_name";
  if (!Number.isSafeInteger(pr?.user?.id) || pr.user.id !== actorId) return "foreign_pr_author";
  if (!SHA40_RE.test(pr?.head?.sha ?? "")) return "foreign_pr_head_sha";
  return null;
}

/** 커밋이 이 계획의 결과인지 판정한다(부모·plan_hash·커밋 SHA). 통과하면 null. tree는 호출자가 따로 맞춘다. */
function commitMismatchReason(commit, headSha, plan) {
  if (!commit || commit.sha !== headSha) return "pr_head_mismatch";
  if (!Array.isArray(commit.parents) || commit.parents.length !== 1 || commit.parents[0]?.sha !== plan.source_revision) return "pr_parent_mismatch";
  const hashLine = PLAN_HASH_LINE_RE.exec(commit.message ?? "");
  if (!hashLine || hashLine[1] !== plan.plan_hash) return "pr_plan_hash_mismatch";
  if (!commit.tree?.sha) return "pr_content_mismatch";
  return null;
}

async function reviewCandidates(ctx, candidates) {
  const { call, branch, plan, base, fullName, actorId } = ctx;
  if (candidates.length > 1) return outcome("ref_conflict", { branch, reason: "multiple_open_init_prs" });
  const pr = candidates[0];
  const ownership = pullOwnershipReason(pr, { fullName, base, actorId });
  if (ownership) return outcome("ref_conflict", { branch, pr: summarizePr(pr), reason: ownership });

  let headCommit;
  try {
    headCommit = await call("getCommit", { sha: pr.head.sha });
  } catch (e) {
    if (e instanceof LockLost) throw e;
    return outcome("outcome_unknown", { branch, pr: summarizePr(pr), reason: "pr_commit_lookup_failed" });
  }
  const mismatch = commitMismatchReason(headCommit, pr.head.sha, plan);
  if (mismatch) return outcome("ref_conflict", { branch, pr: summarizePr(pr), reason: mismatch });

  const baseCommit = await readBaseCommit(ctx);
  const tree = await buildTree(ctx, baseCommit);
  if (headCommit.tree.sha !== tree.sha) return outcome("ref_conflict", { branch, pr: summarizePr(pr), reason: "pr_content_mismatch" });
  return outcome("existing_pr", { branch, pr: summarizePr(pr) });
}

async function reuseExistingRef(ctx) {
  const { call, plan, branch, fullRef, treeSha, base } = ctx;
  let ref;
  try {
    ref = await call("getRef", { ref: fullRef });
  } catch (e) {
    if (e instanceof LockLost) throw e;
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
  } catch (e) {
    if (e instanceof LockLost) throw e;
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
  return openPull(ctx, { reusedRef: true, expectedSha: ref.object.sha });
}

/** PR 생성. 422면 다른 실행이 만든 PR을 같은 소유 검사로 다시 본다(경합). */
async function openPull(ctx, { reusedRef, expectedSha }) {
  const { call, branch, base, plan } = ctx;
  const title = `knowledge: 정본 초기화 계획 적용 (${branch})`;
  const body = [
    "외부 저장소 정본 초기화 계획을 적용하는 PR이다. 기본 브랜치에 직접 쓰지 않는다.",
    "",
    `- 계획 해시: ${plan.plan_hash}`,
    `- 기준 커밋: ${plan.source_revision}`,
    `- 생성 ${plan.counts.create}건 · 기존 유지 ${plan.counts.exists}건 · 수동 확인 ${plan.counts.manual}건`,
  ].join("\n");
  let pr;
  try {
    pr = await call("createPull", { head: branch, base, title, body });
  } catch (e) {
    if (e instanceof LockLost) throw e;
    if (e?.status === 422) {
      // 다른 실행이 방금 PR을 만들었을 수 있다. 다시 확인하고 같은 소유 검사를 거친다.
      const again = await listInitCandidates(call, ctx.fullName);
      if (again.incomplete) return outcome("outcome_unknown", { branch, reused_ref: reusedRef, reason: `${again.incomplete}_after_pull` });
      if (again.candidates.length > 0) return reviewCandidates(ctx, again.candidates);
    }
    return outcome("outcome_unknown", { branch, reused_ref: reusedRef, reason: "create_pull_failed" });
  }
  // M1: 응답이 우리가 만든 PR인지 확인한 뒤에만 created. 아니면 재시도 없이 outcome_unknown(잠금 유지).
  if (!isCreatedPullAsExpected(pr, ctx, expectedSha)) {
    return outcome("outcome_unknown", { branch, reused_ref: reusedRef, reason: "create_pull_unexpected" });
  }
  return outcome("created", { branch, pr: summarizePr(pr), reused_ref: reusedRef });
}

/** createPull 응답 검사: 양의 정수 번호, 우리 PR 소유 조건, head 이름과 기대 커밋 SHA가 모두 맞아야 한다. */
function isCreatedPullAsExpected(pr, { fullName, base, actorId, branch }, expectedSha) {
  if (!Number.isSafeInteger(pr?.number) || pr.number <= 0) return false;
  if (pullOwnershipReason(pr, { fullName, base, actorId }) !== null) return false;
  if (pr.head?.ref !== branch) return false;
  return pr.head.sha === expectedSha;
}
