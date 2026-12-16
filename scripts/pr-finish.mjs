#!/usr/bin/env node
// RPL-330: 이미 승인된 PR을 마무리하는 실행 보조 도구.
// CI 완료를 기다린 뒤, 검수한 SHA에 고정해 rebase merge 한다.
// 병합 "허용 여부"(검수 등급, Owner 확인 대상)는 판단하지 않는다. 그 판단은 기존 규칙의 몫이다.
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { DEFAULT_POLICY_PATH, RECEIPT_REASON, harnessSnapshot, loadActiveBranchPolicy, loadBranchPolicy, verifyReviewReceipt } from "./lib/review-receipt.mjs";
import { prHarnessDevSha } from "./lib/review-receipt-merge-guard.mjs";

export const EXIT = {
  merged: 0,
  usage: 2,
  sha_mismatch: 10,
  check_failed: 11,
  timeout: 12,
  not_mergeable: 13,
  refused_base: 14,
  pr_not_open: 15,
  merge_failed: 16,
  no_checks: 17,
  api_error: 18,
  // RPL-366: 독립 검수 영수증이 없거나 맞지 않으면 병합 API를 부르지 않는다.
  review_receipt_missing: 19,
  review_receipt_invalid: 20,
  review_receipt_mismatch: 21,
  review_receipt_rejected: 22,
  review_receipt_insufficient: 23,
  review_receipt_policy_invalid: 24,
  // RPL-460: 검수 강도를 런타임에서 확인하지 못해(UNKNOWN) 그 강도가 필요한 등급을 인정할 수 없다.
  review_receipt_evidence_insufficient: 25,
};

const OK_CONCLUSIONS = new Set(["success", "skipped", "neutral"]);
const JIRA_KEY_RE = /\bRPL-[1-9][0-9]*\b/iu; // scripts/lib/jira-tracking-guard.mjs 와 같은 키 형식
const SHA_RE = /^[0-9a-f]{40}$/;
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const NO_CHECK_GRACE_SEC = 120; // 체크가 하나도 없을 때 나타나길 기다리는 시간
const MERGEABLE_RETRIES = 5;
const MAX_PAGES = 20;
// RPL-522: 기본 CI 대기 일정(분). 필수 CI 평균 13.0분·최대 14.8분 기준으로, 고정 30초 확인(약 30회) 대신 3~5회로 줄인다.
const DEFAULT_SCHEDULE_MIN = [5, 5, 3, 2, 1];
const SCHEDULE_TAIL_SEC = 120; // 일정을 다 쓴 뒤 반복하는 간격
const MERGEABLE_RECHECK_MAX_SEC = 5; // mergeable 재조회 간격 상한(기존 Math.min(intervalSec,5)과 같다)

class Stop extends Error {
  constructor(reason, message) {
    super(message);
    this.reason = reason;
  }
}

// RPL-522: "5,5,3" 같은 분 목록을 양수 숫자 배열로 바꾼다. 빈 값·빈 항목·0 이하·숫자가 아닌 값은 거부한다.
export function parseSchedule(text) {
  const parts = String(text ?? "").split(",");
  const out = parts.map((p) => {
    const s = p.trim();
    const v = s === "" ? NaN : Number(s);
    if (!Number.isFinite(v) || !(v > 0)) throw new Error(`--schedule 값은 양수 분 목록이어야 합니다(잘못된 항목: "${p}")`);
    return v;
  });
  return out;
}

export function parseArgs(argv) {
  // intervalSec·scheduleMin 은 기본값 없이 비워 둔다. 둘 다 비면 기본 일정(DEFAULT_SCHEDULE_MIN)을 쓴다.
  const o = { timeoutMin: 25, intervalSec: undefined, scheduleMin: undefined, json: false, dryRun: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const val = () => {
      if (i + 1 >= argv.length) throw new Error(`${a} 값이 필요합니다`);
      return argv[++i];
    };
    if (a === "--repo") o.repo = val();
    else if (a === "--pr") o.pr = val();
    else if (a === "--sha") o.sha = val();
    else if (a === "--timeout-min") o.timeoutMin = Number(val());
    else if (a === "--interval-sec") o.intervalSec = Number(val());
    else if (a === "--schedule") o.scheduleMin = parseSchedule(val());
    else if (a === "--json") o.json = true;
    else if (a === "--dry-run") o.dryRun = true;
    else throw new Error(`알 수 없는 옵션: ${a}`);
  }
  if (!o.repo || !REPO_RE.test(o.repo)) throw new Error("--repo <owner/repo> 가 필요합니다");
  if (!/^[1-9][0-9]*$/.test(String(o.pr ?? ""))) throw new Error("--pr <번호> 는 양의 정수여야 합니다");
  o.pr = Number(o.pr);
  if (!SHA_RE.test(o.sha ?? "")) throw new Error("--sha 는 40자리 소문자 hex 전체 SHA여야 합니다");
  if (!(o.timeoutMin > 0)) throw new Error("--timeout-min 는 0보다 커야 합니다");
  if (o.intervalSec !== undefined && o.scheduleMin !== undefined) {
    throw new Error("--schedule 과 --interval-sec 는 함께 쓸 수 없습니다");
  }
  // RPL-522: --interval-sec 는 값이 있으면 고정 간격 모드다(하위 호환). 빈 값·0·음수·NaN 은 여기서 거부한다.
  if (o.intervalSec !== undefined && !(Number.isFinite(o.intervalSec) && o.intervalSec > 0)) {
    throw new Error("--interval-sec 는 0보다 큰 숫자여야 합니다");
  }
  return o;
}

// 기본 gh 실행기. args 배열을 받아 stdout 문자열을 돌려주고, 실패하면 throw 한다.
export function realGh(args) {
  const r = spawnSync("gh", args, { encoding: "utf8" });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error((r.stderr || r.stdout || `gh exit ${r.status}`).trim());
  return r.stdout;
}

const realSleep = (ms) => new Promise((res) => setTimeout(res, ms));

// RPL-366 F-02: 병합 직전 하네스 스냅샷. 읽지 못하면 정책 거부로 멈춘다(병합 요청 없음).
function finalHarnessSnapshot() {
  try {
    return harnessSnapshot(DEFAULT_POLICY_PATH);
  } catch (e) {
    throw new Stop(e.reason ?? RECEIPT_REASON.policy, e.message);
  }
}

export async function finishPr(opts, deps = {}) {
  const gh = deps.gh ?? realGh;
  const sleep = deps.sleep ?? realSleep;
  const { repo, pr, sha } = opts;
  const timeoutSec = opts.timeoutMin * 60;
  // RPL-522: 고정 간격(intervalSec)과 일정(scheduleMin) 중 하나만 쓴다. 둘 다 주면 오류다.
  if (opts.intervalSec !== undefined && opts.scheduleMin !== undefined) {
    throw new Error("--schedule 과 --interval-sec 는 함께 쓸 수 없습니다");
  }
  const fixedSec = opts.intervalSec;
  const scheduleSec = (opts.scheduleMin ?? DEFAULT_SCHEDULE_MIN).map((m) => m * 60);
  // k번째 대기 간격(초). 고정 모드면 항상 같은 값, 일정 모드면 일정을 쓰고 소진 후 2분 반복.
  const waitSecFor = (k) => {
    if (fixedSec !== undefined) return fixedSec;
    return k < scheduleSec.length ? scheduleSec[k] : SCHEDULE_TAIL_SEC;
  };
  // mergeable 재조회 간격: 기존과 같게 최대 5초. 고정 모드는 min(intervalSec,5), 일정 모드는 5초다.
  const recheckSec = Math.min(fixedSec ?? MERGEABLE_RECHECK_MAX_SEC, MERGEABLE_RECHECK_MAX_SEC);
  let waits = 0;
  const result = { pr, reviewed_sha: sha, checks: [], merged: false, merge_sha: null, stopped_reason: null };
  const getJson = (path) => {
    try {
      return JSON.parse(gh(["api", path]));
    } catch (e) {
      throw new Stop("api_error", `GitHub API 호출 실패(${path}): ${e.message}`);
    }
  };
  const log = deps.log ?? (() => {});
  const verifyReceipt = deps.verifyReceipt ?? verifyReviewReceipt;
  // RPL-366 R3 A: 하네스 dev 의 실제 SHA(API)는 외부 허용 판정의 최신 확인에 쓴다. 주입된 검증기(테스트)에서는 조회하지 않는다.
  // RPL-366 F-02: 조회는 호출할 때마다 다시 한다(CI 대기 전·병합 직전). 테스트는 deps.harnessDevShaLookup 으로 바꾼다.
  const lookupHarnessDevSha = deps.harnessDevShaLookup
    ?? (deps.verifyReceipt ? () => undefined : () => prHarnessDevSha(process.cwd(), deps.env ?? process.env) ?? undefined);
  const harnessDevSha = lookupHarnessDevSha();

  const checkPr = () => {
    const p = getJson(`repos/${repo}/pulls/${pr}`);
    if (p.state !== "open" || p.merged === true) throw new Stop("pr_not_open", "PR이 열려 있지 않습니다");
    if (p.base?.ref === "main") throw new Stop("refused_base", "main 대상 병합은 거부합니다(승격은 Owner 확인 필요)");
    if (p.head?.sha !== sha) {
      throw new Stop("sha_mismatch", `SHA 불일치: 검수 ${sha} / 현재 ${p.head?.sha}`);
    }
    return p;
  };

  try {
    const prInfo = checkPr();
    // RPL-526 R3(M-02 필수 2): 병합 경로는 base 이름이 없으면 공통 판정으로 넘기지 않고 멈춘다.
    // 진단용 verify(CLI, 병합 아님)는 base 없이도 기존 동작을 유지한다. 공통 판정은 mergeIntent 로 같은 거부를 한다.
    if (!prInfo.base?.ref) throw new Stop("base_missing", "PR base 브랜치 이름을 확인하지 못해 병합하지 않습니다(fail-closed)");

    // RPL-366: 체크를 기다리기 전에 검수 영수증부터 확인한다. 없거나 맞지 않으면 병합하지 않는다.
    // RPL-495: base 는 UNKNOWN 강도 영수증의 dev·master 완화 판정에만 쓴다(main 은 거부).
    const receipt = verifyReceipt({ repo, pr, sha, env: deps.env ?? process.env, base: prInfo.base?.ref, baseSha: prInfo.base?.sha, harnessDevSha, mergeIntent: true });
    if (!receipt.ok) throw new Stop(receipt.stopped_reason, receipt.message);
    // RPL-495: UNKNOWN 이 허용 사유로 통과했으면 판정 출력에 사유를 남긴다.
    if (receipt.note) result.receipt_note = receipt.note;

    let elapsed = 0;
    for (;;) {
      const runs = [];
      let totalCount = null;
      for (let page = 1; page <= MAX_PAGES; page++) {
        const cr = getJson(`repos/${repo}/commits/${sha}/check-runs?per_page=100&page=${page}`);
        // fail-closed: total_count가 유한한 숫자가 아니면 전체 체크 수를 알 수 없으므로 병합하지 않는다.
        if (typeof cr.total_count !== "number" || !Number.isFinite(cr.total_count)) {
          throw new Stop("api_error", "check-runs total_count가 유한한 숫자가 아닙니다");
        }
        totalCount = cr.total_count;
        const got = cr.check_runs ?? [];
        runs.push(...got);
        if (runs.length >= totalCount || got.length === 0) break;
      }
      // fail-closed: 일부 페이지를 못 읽었으면 실패 체크를 놓칠 수 있으므로 병합하지 않는다.
      if (runs.length !== totalCount) {
        throw new Stop("api_error", `check-runs를 모두 읽지 못했습니다(${runs.length}/${totalCount})`);
      }
      const st = getJson(`repos/${repo}/commits/${sha}/status`);
      const statuses = st.statuses ?? [];
      result.checks = [
        ...runs.map((c) => ({ name: c.name, conclusion: c.status === "completed" ? c.conclusion : c.status })),
        ...statuses.map((s) => ({ name: s.context, conclusion: s.state === "pending" ? "pending" : s.state })),
      ];
      const bad = [
        ...runs.filter((c) => c.status === "completed" && !OK_CONCLUSIONS.has(c.conclusion)),
        ...statuses.filter((s) => s.state === "failure" || s.state === "error"),
        ...(statuses.length > 0 && (st.state === "failure" || st.state === "error") && !statuses.some((s) => s.state === "failure" || s.state === "error")
          ? [{ name: "combined-status" }]
          : []),
      ];
      if (bad.length) {
        throw new Stop("check_failed", `체크 실패: ${bad.map((b) => b.name ?? b.context).join(", ")}`);
      }
      const total = runs.length + statuses.length;
      const pending =
        runs.some((c) => c.status !== "completed") || statuses.some((s) => s.state === "pending") ||
        (statuses.length > 0 && st.state !== "success");
      if (total > 0 && !pending) break;
      if (total === 0 && elapsed >= NO_CHECK_GRACE_SEC) {
        throw new Stop("no_checks", "체크가 하나도 나타나지 않아 중단합니다");
      }
      const waitSec = waitSecFor(waits);
      // 다음 대기가 상한을 넘으면 바로 timeout 처리한다(기존 동작과 같다).
      if (elapsed + waitSec > timeoutSec) {
        throw new Stop("timeout", `${opts.timeoutMin}분 안에 체크가 끝나지 않았습니다`);
      }
      log(total === 0 ? "체크 대기 중(아직 없음)" : "체크 진행 중");
      await sleep(waitSec * 1000);
      elapsed += waitSec;
      waits++;
    }

    // 병합 직전 재검증: head SHA가 그대로인지, 병합 가능한지.
    let p = checkPr();
    for (let i = 0; p.mergeable === null || p.mergeable === undefined; i++) {
      if (i >= MERGEABLE_RETRIES) throw new Stop("not_mergeable", "mergeable 상태가 계산되지 않았습니다");
      await sleep(recheckSec * 1000);
      p = checkPr();
    }
    if (p.mergeable !== true) throw new Stop("not_mergeable", "병합할 수 없는 상태입니다(충돌 등)");
    // RPL-366 MAJOR-04: 체크 대기 중 base 이름·SHA가 바뀌었으면 병합하지 않는다. 영수증도 현재 base 로 다시 검증한다.
    if (p.base?.ref !== prInfo.base?.ref || p.base?.sha !== prInfo.base?.sha) {
      throw new Stop("base_changed", `PR base 가 체크 대기 중 바뀌었습니다(처음 ${prInfo.base?.ref}@${String(prInfo.base?.sha).slice(0, 12)} / 현재 ${p.base?.ref}@${String(p.base?.sha).slice(0, 12)}). 병합하지 않습니다`);
    }
    // RPL-366 F-02: 병합 직전에 하네스 dev SHA 를 다시 조회한다. 영수증 판정과 병합 방식은 같은 하네스 스냅샷에서 정한다.
    const harnessDevShaNow = lookupHarnessDevSha();
    const finalSnap = deps.verifyReceipt ? undefined : finalHarnessSnapshot();
    const finalBranchPolicy = deps.branchPolicy
      ?? (finalSnap ? loadBranchPolicy(DEFAULT_POLICY_PATH, { trust: "base-ref", snapshot: finalSnap }) : loadActiveBranchPolicy());
    const receiptAgain = verifyReceipt({
      repo, pr, sha, env: deps.env ?? process.env, base: p.base?.ref, baseSha: p.base?.sha,
      harnessDevSha: harnessDevShaNow, policySnapshot: finalSnap, branchPolicy: finalBranchPolicy, mergeIntent: true,
    });
    if (!receiptAgain.ok) throw new Stop(receiptAgain.stopped_reason, receiptAgain.message);

    if (opts.dryRun) {
      result.stopped_reason = null;
      result.dry_run = true;
      return result;
    }

    let out;
    try {
      out = JSON.parse(
        // RPL-511: 병합 방식은 정책 파일의 통합 브랜치 값(기본 rebase). 훅 가드와 같은 값을 쓴다.
        gh(["api", "-X", "PUT", `repos/${repo}/pulls/${pr}/merge`, "-f", `merge_method=${finalBranchPolicy.mergeMethod}`, "-f", `sha=${sha}`]),
      );
    } catch (e) {
      throw new Stop("merge_failed", `병합 요청 실패: ${e.message}`);
    }
    if (out.merged !== true) throw new Stop("merge_failed", `병합되지 않았습니다: ${out.message ?? "응답 없음"}`);
    result.merged = true;
    result.merge_sha = out.sha ?? null;
    // RPL-342: Jira는 쓰지 않는다. 병합 후 상태 전환이 필요하다는 안내만 결과에 남긴다.
    const key = typeof p.title === "string" ? p.title.match(JIRA_KEY_RE)?.[0].toUpperCase() : undefined;
    if (key) result.jira_followup = { key, action: "transition_to_done_required" };
    return result;
  } catch (e) {
    if (e instanceof Stop) {
      result.stopped_reason = e.reason;
      result.message = e.message;
      return result;
    }
    throw e;
  }
}

export function exitCodeFor(result) {
  if (result.merged || result.dry_run) return EXIT.merged;
  return EXIT[result.stopped_reason] ?? EXIT.api_error;
}

export function renderText(result) {
  const lines = [];
  for (const c of result.checks) lines.push(`- 체크 ${c.name}: ${c.conclusion}`);
  if (result.receipt_note) lines.push(result.receipt_note);
  if (result.merged) {
    lines.push(`병합 완료: PR #${result.pr} (검수 SHA ${result.reviewed_sha}, 결과 SHA ${result.merge_sha})`);
    if (result.jira_followup) lines.push(`Jira 후속: ${result.jira_followup.key} 상태를 완료로 전환해야 합니다(자동 전환 안 함)`);
  }
  else if (result.dry_run) lines.push(`dry-run: PR #${result.pr} 병합 준비 완료(실제 병합은 하지 않음)`);
  else lines.push(`병합 안 함: PR #${result.pr} - ${result.stopped_reason}${result.message ? ` (${result.message})` : ""}`);
  return lines.join("\n");
}

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (e) {
    console.error(`${e.message}\n사용법: node scripts/pr-finish.mjs --repo <owner/repo> --pr <n> --sha <40-hex> [--timeout-min 25] [--schedule 5,5,3,2,1 | --interval-sec 30] [--json] [--dry-run]\n  --schedule: 확인 간격(분) 목록, 기본 5,5,3,2,1. 다 쓰면 2분 간격으로 반복한다.\n  --interval-sec: 고정 간격(초). --schedule 과 함께 쓸 수 없다.`);
    process.exit(EXIT.usage);
  }
  const result = await finishPr(opts, { log: opts.json ? undefined : (m) => console.error(m) });
  const { message, dry_run, ...rest } = result;
  console.log(opts.json ? JSON.stringify({ ...rest, ...(dry_run ? { dry_run } : {}) }, null, 2) : renderText(result));
  process.exit(exitCodeFor(result));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) await main();
