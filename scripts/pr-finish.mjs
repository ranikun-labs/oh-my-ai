#!/usr/bin/env node
// RPL-330: 이미 승인된 PR을 마무리하는 실행 보조 도구.
// CI 완료를 기다린 뒤, 검수한 SHA에 고정해 병합(기본 rebase)한다.
// 병합 "허용 여부"(검수 등급, Owner 확인 대상)는 판단하지 않는다. 그 판단은 기존 규칙의 몫이다.
// RPL-467: GitHub API 호출 한도에 맞춰 간격을 조절하고, 한도에 걸리면 rate_limited(25)로 멈춘다.
//   재개 방법: reset_at 이후에 같은 인자로 다시 실행한다(같은 PR·SHA의 결과는 다시 계산한다).
//   같은 PR·SHA를 이미 다른 실행이 보고 있으면 중복 호출하지 않고 그 실행의 결과를 기다린다(잠금 파일).
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { verifyReviewReceipt } from "./lib/review-receipt.mjs";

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
  // RPL-467: GitHub API 한도 근접·도달. reset_at 이후 같은 명령을 다시 실행하면 이어서 진행한다.
  rate_limited: 25,
};

const OK_CONCLUSIONS = new Set(["success", "skipped", "neutral"]);
const JIRA_KEY_RE = /\bRPL-[1-9][0-9]*\b/iu; // scripts/lib/jira-tracking-guard.mjs 와 같은 키 형식
const SHA_RE = /^[0-9a-f]{40}$/;
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const MERGE_METHODS = new Set(["merge", "squash", "rebase"]);
const NO_CHECK_GRACE_SEC = 120; // 체크가 하나도 없을 때 나타나길 기다리는 시간
const MERGEABLE_RETRIES = 5;
const MAX_PAGES = 20;
// RPL-467 간격 정책
const RATE_SLOW_RATIO = 0.5; // 남은 한도 50% 미만이면 간격을 두 배로
const RATE_STOP_RATIO = 0.1; // 남은 한도 10% 미만이면 rate_limited로 멈춘다
const MAX_INTERVAL_SEC = 120;
const GROW_AFTER_SEC = 600; // 10분 넘게 pending이면 간격을 천천히 늘린다
const GROW_FACTOR = 1.5;
const LOCK_POLL_SEC = 5; // 다른 실행의 결과를 기다릴 때 확인 주기(GitHub API를 쓰지 않는다)

class Stop extends Error {
  constructor(reason, message, reset_at) {
    super(message);
    this.reason = reason;
    if (reason === "rate_limited") this.reset_at = reset_at ?? null;
  }
}

export function parseArgs(argv) {
  const o = { timeoutMin: 25, intervalSec: 30, json: false, dryRun: false, mergeMethod: "rebase" };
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
    else if (a === "--merge-method") o.mergeMethod = val();
    else if (a === "--json") o.json = true;
    else if (a === "--dry-run") o.dryRun = true;
    else throw new Error(`알 수 없는 옵션: ${a}`);
  }
  if (!o.repo || !REPO_RE.test(o.repo)) throw new Error("--repo <owner/repo> 가 필요합니다");
  if (!/^[1-9][0-9]*$/.test(String(o.pr ?? ""))) throw new Error("--pr <번호> 는 양의 정수여야 합니다");
  o.pr = Number(o.pr);
  if (!SHA_RE.test(o.sha ?? "")) throw new Error("--sha 는 40자리 소문자 hex 전체 SHA여야 합니다");
  if (!(o.timeoutMin > 0) || !(o.intervalSec > 0)) throw new Error("--timeout-min/--interval-sec 는 0보다 커야 합니다");
  if (!MERGE_METHODS.has(o.mergeMethod)) throw new Error("--merge-method 는 merge|squash|rebase 중 하나여야 합니다");
  return o;
}

// 기본 gh 실행기. args 배열을 받아 stdout 문자열을 돌려주고, 실패하면 throw 한다.
// 실패 시 error.stdout 에 gh 가 낸 stdout(--include 헤더 포함)을 실어 준다. 304도 여기로 온다.
export function realGh(args) {
  const r = spawnSync("gh", args, { encoding: "utf8" });
  if (r.error) throw r.error;
  if (r.status !== 0) {
    const e = new Error((r.stderr || r.stdout || `gh exit ${r.status}`).trim());
    e.stdout = r.stdout;
    throw e;
  }
  return r.stdout;
}

const realSleep = (ms) => new Promise((res) => setTimeout(res, ms));

// RPL-467: `gh api -i` 출력에서 상태 코드·헤더·본문을 나눈다. 헤더가 없으면 본문 전체로 본다.
export function parseGhOutput(out) {
  const text = String(out ?? "");
  if (!/^HTTP\/\d/.test(text)) return { status: null, headers: {}, body: text };
  const sep = text.search(/\r?\n\r?\n/);
  const head = sep < 0 ? text : text.slice(0, sep);
  const body = sep < 0 ? "" : text.slice(sep).replace(/^\r?\n\r?\n/, "");
  const lines = head.split(/\r?\n/);
  const status = Number(lines[0].split(" ")[1]);
  const headers = {};
  for (const l of lines.slice(1)) {
    const i = l.indexOf(":");
    if (i > 0) headers[l.slice(0, i).trim().toLowerCase()] = l.slice(i + 1).trim();
  }
  return { status, headers, body };
}

const num = (v) => {
  if (v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

// RPL-467: X-RateLimit-* / Retry-After 헤더를 해석한다. reset_at은 Retry-After가 있으면 그것을, 없으면 Reset을 쓴다.
export function rateInfo(headers, now = Date.now()) {
  const remaining = num(headers["x-ratelimit-remaining"]);
  const limit = num(headers["x-ratelimit-limit"]);
  const resetEpoch = num(headers["x-ratelimit-reset"]);
  const retryAfter = num(headers["retry-after"]);
  let reset_at = null;
  if (retryAfter !== null) reset_at = new Date(now + retryAfter * 1000).toISOString();
  else if (resetEpoch !== null) reset_at = new Date(resetEpoch * 1000).toISOString();
  return {
    remaining,
    ratio: remaining !== null && limit ? remaining / limit : null,
    retry_after: retryAfter,
    reset_at,
  };
}

// RPL-467: 간격 정책. 기본 간격 → 남은 한도 10~50%면 두 배(최대 120초) → 10분 넘게 pending이면 ×1.5(최대 120초).
// 사용자가 준 기본 간격이 120초보다 크면 그 값을 존중한다(줄이지 않는다).
export function adaptiveIntervalSec(base, ratio, elapsedSec) {
  let iv = base;
  if (ratio !== null && ratio < RATE_SLOW_RATIO) iv = Math.min(MAX_INTERVAL_SEC, base * 2);
  if (elapsedSec >= GROW_AFTER_SEC) iv = Math.min(MAX_INTERVAL_SEC, iv * GROW_FACTOR);
  return Math.max(base, iv);
}

// RPL-467: 잠금·결과 파일 경로. 키는 sha256(repo|pr|sha)다.
export function runKey(opts) {
  return createHash("sha256").update(`${opts.repo}|${opts.pr}|${opts.sha}`).digest("hex");
}
export function defaultStateDir(env = process.env) {
  return path.join(env.XDG_STATE_HOME || path.join(os.homedir(), ".local", "state"), "oh-my-ai", "ci-watch");
}
export const lockPathFor = (dir, opts) => path.join(dir, `${runKey(opts)}.lock`);
export const resultPathFor = (dir, opts, runId) => path.join(dir, `${runKey(opts)}.${runId}.result.json`);

const defaultIsAlive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
};

function readJsonOrNull(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function writeResultAtomic(file, result) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(result));
  fs.renameSync(tmp, file);
}

function timeoutResult(opts, message) {
  return { pr: opts.pr, reviewed_sha: opts.sha, checks: [], merged: false, merge_sha: null, stopped_reason: "timeout", message };
}

// 잠금을 잡고 body를 실행한다. 이미 살아 있는 실행이 같은 PR·SHA를 보고 있으면 그 결과를 기다린다.
async function withLock(opts, deps, body) {
  const dir = deps.stateDir;
  const key = runKey(opts);
  const lockFile = lockPathFor(dir, opts);
  const isAlive = deps.isAlive ?? defaultIsAlive;
  const sleep = deps.sleep ?? realSleep;
  const log = deps.log ?? (() => {});
  const mine = { pid: process.pid, started_at: new Date().toISOString(), run_id: randomUUID(), dry_run: !!opts.dryRun };
  const timeoutSec = opts.timeoutMin * 60;
  fs.mkdirSync(dir, { recursive: true });

  const tryCreate = () => {
    let fd;
    try {
      fd = fs.openSync(lockFile, "wx"); // atomic create: 이미 있으면 EEXIST
    } catch (e) {
      if (e.code === "EEXIST") return false;
      throw e;
    }
    try {
      fs.writeSync(fd, JSON.stringify(mine));
    } finally {
      fs.closeSync(fd);
    }
    return true;
  };
  const removeOwnLock = () => {
    const cur = readJsonOrNull(lockFile);
    if (cur && cur.run_id === mine.run_id) fs.rmSync(lockFile, { force: true });
  };

  for (;;) {
    if (tryCreate()) break;
    const holder = readJsonOrNull(lockFile);
    if (holder === null) {
      if (!fs.existsSync(lockFile)) continue; // 방금 풀렸다
      // 잠금 파일이 아직 다 써지지 않았을 수 있다. 아래에서 살아 있는 것으로 보고 기다린다.
    } else if (typeof holder.pid === "number" && !isAlive(holder.pid)) {
      log("이전 실행이 중단된 잠금을 이어받습니다");
      fs.rmSync(lockFile, { force: true });
      continue;
    }
    const sameMode = (h) => !!h?.dry_run === mine.dry_run;
    const resFile = holder?.run_id ? resultPathFor(dir, opts, holder.run_id) : null;
    let waited = 0;
    for (;;) {
      // 순서가 중요하다: 잠금이 사라졌는지 먼저 보고 결과를 읽어야, 보유자가 결과를 쓴 뒤 잠금을 푸는 순서와 맞는다.
      const lockGone = !fs.existsSync(lockFile);
      const r = resFile ? readJsonOrNull(resFile) : null;
      if (r && (sameMode(holder) || r.merged === true)) return r;
      if (lockGone) break;
      if (holder && typeof holder.pid === "number" && !isAlive(holder.pid)) {
        fs.rmSync(lockFile, { force: true });
        break;
      }
      if (waited >= timeoutSec) {
        return timeoutResult(opts, `다른 실행(pid ${holder?.pid ?? "?"})의 결과를 ${opts.timeoutMin}분 안에 받지 못했습니다`);
      }
      log("같은 PR·SHA를 다른 실행이 확인 중이라 결과를 기다립니다");
      await sleep(LOCK_POLL_SEC * 1000);
      waited += LOCK_POLL_SEC;
    }
  }

  try {
    let result;
    try {
      result = await body();
    } catch (e) {
      writeResultAtomic(resultPathFor(dir, opts, mine.run_id), {
        pr: opts.pr, reviewed_sha: opts.sha, checks: [], merged: false, merge_sha: null,
        stopped_reason: "api_error", message: `예상하지 못한 실패: ${e.message}`,
      });
      throw e;
    }
    writeResultAtomic(resultPathFor(dir, opts, mine.run_id), result);
    return result;
  } finally {
    removeOwnLock();
  }
}

export async function finishPr(opts, deps = {}) {
  const stateDir = deps.stateDir ?? defaultStateDir(deps.env ?? process.env);
  return withLock(opts, { ...deps, stateDir }, () => runFinish(opts, deps));
}

async function runFinish(opts, deps) {
  const gh = deps.gh ?? realGh;
  const sleep = deps.sleep ?? realSleep;
  const { repo, pr, sha } = opts;
  const timeoutSec = opts.timeoutMin * 60;
  const baseInterval = opts.intervalSec;
  const mergeMethod = opts.mergeMethod ?? "rebase";
  const result = { pr, reviewed_sha: sha, checks: [], merged: false, merge_sha: null, stopped_reason: null };
  const log = deps.log ?? (() => {});
  const verifyReceipt = deps.verifyReceipt ?? verifyReviewReceipt;

  // RPL-467: 한 실행 안에서만 유지하는 ETag 캐시(URL 기준)와 마지막으로 본 남은 한도 비율.
  const etagCache = new Map();
  let lastRatio = null;

  const getJson = (urlPath) => {
    const cached = etagCache.get(urlPath);
    const args = ["api", "-i"];
    if (cached) args.push("-H", `If-None-Match: ${cached.etag}`);
    args.push(urlPath);
    let res;
    let errText = "";
    try {
      res = parseGhOutput(gh(args));
    } catch (e) {
      errText = String(e.message ?? "");
      res = parseGhOutput(e.stdout ?? "");
    }
    const status = res.status ?? Number(errText.match(/HTTP (\d{3})/)?.[1] ?? NaN);
    const info = rateInfo(res.headers);
    if (info.ratio !== null) lastRatio = info.ratio;
    if (status === 304 && cached) return JSON.parse(cached.body); // 변경 없음: 캐시 본문 재사용
    if (errText || (Number.isFinite(status) && status >= 400)) {
      const text = `${errText}\n${res.body}`;
      const limited = status === 429 || (status === 403 && (info.remaining === 0 || info.retry_after !== null || /rate limit/i.test(text)));
      if (limited) throw new Stop("rate_limited", `GitHub API 호출 한도에 걸렸습니다(${urlPath})`, info.reset_at);
      throw new Stop("api_error", `GitHub API 호출 실패(${urlPath}): ${errText || `HTTP ${status}`}`);
    }
    // 한도 보호: 남은 비율이 10% 아래면 더 부르지 않고 멈춘다(병합 전이므로 fail-closed).
    if (info.ratio !== null && info.ratio < RATE_STOP_RATIO) {
      throw new Stop("rate_limited", `GitHub API 남은 한도가 ${Math.round(info.ratio * 100)}%라 중단합니다`, info.reset_at);
    }
    const etag = res.headers.etag;
    if (etag) etagCache.set(urlPath, { etag, body: res.body });
    try {
      return JSON.parse(res.body);
    } catch (e) {
      throw new Stop("api_error", `GitHub API 응답 파싱 실패(${urlPath}): ${e.message}`);
    }
  };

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
    checkPr();

    // RPL-366: 체크를 기다리기 전에 검수 영수증부터 확인한다. 없거나 맞지 않으면 병합하지 않는다.
    const receipt = verifyReceipt({ repo, pr, sha, env: deps.env ?? process.env });
    if (!receipt.ok) throw new Stop(receipt.stopped_reason, receipt.message);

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
      // RPL-467: 남은 한도와 대기 시간에 따라 간격을 정한다.
      const interval = adaptiveIntervalSec(baseInterval, lastRatio, elapsed);
      if (elapsed + interval > timeoutSec) {
        throw new Stop("timeout", `${opts.timeoutMin}분 안에 체크가 끝나지 않았습니다`);
      }
      log(total === 0 ? "체크 대기 중(아직 없음)" : `체크 진행 중(다음 확인 ${interval}초 뒤)`);
      await sleep(interval * 1000);
      elapsed += interval;
    }

    // 병합 직전 재검증: head SHA가 그대로인지, 병합 가능한지.
    let p = checkPr();
    for (let i = 0; p.mergeable === null || p.mergeable === undefined; i++) {
      if (i >= MERGEABLE_RETRIES) throw new Stop("not_mergeable", "mergeable 상태가 계산되지 않았습니다");
      await sleep(Math.min(baseInterval, 5) * 1000);
      p = checkPr();
    }
    if (p.mergeable !== true) throw new Stop("not_mergeable", "병합할 수 없는 상태입니다(충돌 등)");

    if (opts.dryRun) {
      result.stopped_reason = null;
      result.dry_run = true;
      return result;
    }

    let out;
    try {
      out = JSON.parse(
        gh(["api", "-X", "PUT", `repos/${repo}/pulls/${pr}/merge`, "-f", `merge_method=${mergeMethod}`, "-f", `sha=${sha}`]),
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
      if (e.reason === "rate_limited") result.reset_at = e.reset_at;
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
  if (result.merged) {
    lines.push(`병합 완료: PR #${result.pr} (검수 SHA ${result.reviewed_sha}, 결과 SHA ${result.merge_sha})`);
    if (result.jira_followup) lines.push(`Jira 후속: ${result.jira_followup.key} 상태를 완료로 전환해야 합니다(자동 전환 안 함)`);
  }
  else if (result.dry_run) lines.push(`dry-run: PR #${result.pr} 병합 준비 완료(실제 병합은 하지 않음)`);
  else lines.push(`병합 안 함: PR #${result.pr} - ${result.stopped_reason}${result.message ? ` (${result.message})` : ""}`);
  if (result.stopped_reason === "rate_limited") lines.push(`재개 가능 시각: ${result.reset_at ?? "알 수 없음"} 이후 같은 명령을 다시 실행하세요`);
  return lines.join("\n");
}

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (e) {
    console.error(`${e.message}\n사용법: node scripts/pr-finish.mjs --repo <owner/repo> --pr <n> --sha <40-hex> [--timeout-min 25] [--interval-sec 30] [--merge-method rebase|merge|squash] [--json] [--dry-run]`);
    process.exit(EXIT.usage);
  }
  const result = await finishPr(opts, { log: opts.json ? undefined : (m) => console.error(m) });
  const { message, dry_run, ...rest } = result;
  console.log(opts.json ? JSON.stringify({ ...rest, ...(dry_run ? { dry_run } : {}) }, null, 2) : renderText(result));
  process.exit(exitCodeFor(result));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) await main();
