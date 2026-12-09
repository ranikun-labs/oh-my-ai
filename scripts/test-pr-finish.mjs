#!/usr/bin/env node
// RPL-330: pr-finish 테스트. 가짜 gh만 사용하며 실제 GitHub에는 접근하지 않는다.
import assert from "node:assert/strict";
import { mkdtempSync, existsSync, readdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { finishPr, parseArgs, exitCodeFor, renderText, EXIT, adaptiveIntervalSec, parseGhOutput, lockPathFor, resultPathFor } from "./pr-finish.mjs";

// RPL-467: 테스트마다 격리된 상태 디렉터리(잠금·결과 파일)를 쓴다.
const newStateDir = () => mkdtempSync(join(tmpdir(), "rpl467-state-"));

const SHA = "a".repeat(40);
const OTHER = "b".repeat(40);
const base = { repo: "o/r", pr: 7, sha: SHA, timeoutMin: 1, intervalSec: 30, dryRun: false };

// 시나리오: prs(PR GET 응답 배열, 마지막 값 반복), runs(check-runs 응답 배열), statuses
function fake({ prs, runs, statuses = [[]] }) {
  const calls = [];
  let pi = 0, ri = 0, si = 0;
  const pick = (arr, i) => arr[Math.min(i, arr.length - 1)];
  const gh = (args) => {
    calls.push(args);
    const path = args[args.length - 1];
    if (args[1] === "-X") return JSON.stringify({ merged: true, sha: "c".repeat(40) });
    if (path.endsWith(`/pulls/7`)) return JSON.stringify(pick(prs, pi++));
    if (path.includes("/check-runs")) { const cr = pick(runs, ri++); return JSON.stringify({ total_count: cr.length, check_runs: cr }); }
    if (path.endsWith("/status")) return JSON.stringify({ statuses: pick(statuses, si++) });
    throw new Error(`unexpected ${args}`);
  };
  let slept = 0;
  // RPL-366: 영수증 검증은 test-review-receipt.mjs에서 따로 검증한다. 여기서는 CI·병합 로직만 본다.
  return { gh, calls, sleep: async () => { slept++; }, slept: () => slept, verifyReceipt: () => ({ ok: true }), stateDir: newStateDir() };
}
const pr = (o = {}) => ({ state: "open", base: { ref: "master" }, head: { sha: SHA }, mergeable: true, ...o });
const run = (name, status, conclusion = null) => ({ name, status, conclusion });
const merges = (f) => f.calls.filter((c) => c[1] === "-X");
let n = 0;
const t = async (name, fn) => { await fn(); n++; console.log(`ok - ${name}`); };

await t("시작 시 SHA 불일치는 병합하지 않는다", async () => {
  const f = fake({ prs: [pr({ head: { sha: OTHER } })], runs: [[]] });
  const r = await finishPr(base, f);
  assert.equal(r.stopped_reason, "sha_mismatch");
  assert.equal(merges(f).length, 0);
  assert.equal(exitCodeFor(r), EXIT.sha_mismatch);
});

await t("병합 직전 SHA가 바뀌면 병합하지 않는다", async () => {
  const f = fake({ prs: [pr(), pr({ head: { sha: OTHER } })], runs: [[run("ci", "completed", "success")]] });
  const r = await finishPr(base, f);
  assert.equal(r.stopped_reason, "sha_mismatch");
  assert.equal(merges(f).length, 0);
});

await t("체크 실패는 병합하지 않는다", async () => {
  const f = fake({ prs: [pr()], runs: [[run("ci", "completed", "failure")]] });
  const r = await finishPr(base, f);
  assert.equal(r.stopped_reason, "check_failed");
  assert.equal(exitCodeFor(r), EXIT.check_failed);
  assert.equal(merges(f).length, 0);
});

await t("cancelled 체크도 실패로 본다", async () => {
  const f = fake({ prs: [pr()], runs: [[run("a", "completed", "success"), run("b", "completed", "cancelled")]] });
  assert.equal((await finishPr(base, f)).stopped_reason, "check_failed");
  assert.equal(merges(f).length, 0);
});

await t("commit status 실패도 막는다", async () => {
  const f = fake({ prs: [pr()], runs: [[run("a", "completed", "success")]], statuses: [[{ context: "x", state: "failure" }]] });
  assert.equal((await finishPr(base, f)).stopped_reason, "check_failed");
});

await t("진행 중 -> 성공 후 정확한 인자로 rebase 병합", async () => {
  const f = fake({ prs: [pr()], runs: [[run("ci", "in_progress")], [run("ci", "queued")], [run("ci", "completed", "success"), run("s", "completed", "skipped")]] });
  const r = await finishPr(base, f);
  assert.equal(r.merged, true);
  assert.equal(r.merge_sha, "c".repeat(40));
  assert.equal(f.slept(), 2);
  assert.equal(merges(f).length, 1);
  assert.deepEqual(merges(f)[0], ["api", "-X", "PUT", "repos/o/r/pulls/7/merge", "-f", "merge_method=rebase", "-f", `sha=${SHA}`]);
  assert.equal(exitCodeFor(r), 0);
});

await t("타임아웃이면 병합하지 않는다", async () => {
  const f = fake({ prs: [pr()], runs: [[run("ci", "in_progress")]] });
  const r = await finishPr(base, f);
  assert.equal(r.stopped_reason, "timeout");
  assert.equal(exitCodeFor(r), EXIT.timeout);
  assert.equal(merges(f).length, 0);
});

await t("체크가 처음엔 0개였다가 나타나면 기다렸다 병합", async () => {
  const f = fake({ prs: [pr()], runs: [[], [], [run("ci", "completed", "success")]] });
  const r = await finishPr(base, f);
  assert.equal(r.merged, true);
});

await t("체크가 끝내 없으면 병합하지 않는다", async () => {
  const f = fake({ prs: [pr()], runs: [[]] });
  const r = await finishPr({ ...base, timeoutMin: 10 }, f);
  assert.equal(r.stopped_reason, "no_checks");
  assert.equal(merges(f).length, 0);
});

await t("mergeable false는 병합하지 않는다", async () => {
  const f = fake({ prs: [pr({ mergeable: false })], runs: [[run("ci", "completed", "success")]] });
  const r = await finishPr(base, f);
  assert.equal(r.stopped_reason, "not_mergeable");
  assert.equal(exitCodeFor(r), EXIT.not_mergeable);
  assert.equal(merges(f).length, 0);
});

await t("mergeable null은 재조회 후 true면 병합", async () => {
  const f = fake({ prs: [pr(), pr({ mergeable: null }), pr({ mergeable: true })], runs: [[run("ci", "completed", "success")]] });
  assert.equal((await finishPr(base, f)).merged, true);
});

await t("base가 main이면 거부", async () => {
  const f = fake({ prs: [pr({ base: { ref: "main" } })], runs: [[run("ci", "completed", "success")]] });
  const r = await finishPr(base, f);
  assert.equal(r.stopped_reason, "refused_base");
  assert.equal(exitCodeFor(r), EXIT.refused_base);
  assert.equal(merges(f).length, 0);
});

await t("dry-run은 병합하지 않고 0으로 끝난다", async () => {
  const f = fake({ prs: [pr()], runs: [[run("ci", "completed", "success")]] });
  const r = await finishPr({ ...base, dryRun: true }, f);
  assert.equal(r.merged, false);
  assert.equal(r.stopped_reason, null);
  assert.equal(exitCodeFor(r), 0);
  assert.equal(merges(f).length, 0);
});

await t("짧은/대문자 SHA와 잘못된 인자는 거부", async () => {
  const ok = ["--repo", "o/r", "--pr", "7", "--sha", SHA];
  assert.equal(parseArgs(ok).pr, 7);
  assert.throws(() => parseArgs(["--repo", "o/r", "--pr", "7", "--sha", "abc1234"]), /40/);
  assert.throws(() => parseArgs(["--repo", "o/r", "--pr", "7", "--sha", "A".repeat(40)]), /40/);
  assert.throws(() => parseArgs(["--repo", "o/r", "--pr", "x", "--sha", SHA]), /--pr/);
  assert.throws(() => parseArgs([...ok, "--force"]), /알 수 없는/);
});

// 페이지네이션 가짜: 100개씩 쪼개 응답한다.
function pagedFake(all, totalCount = all.length, statusBody = { statuses: [] }) {
  const calls = [];
  const gh = (args) => {
    calls.push(args);
    const path = args[args.length - 1];
    if (args[1] === "-X") return JSON.stringify({ merged: true, sha: "c".repeat(40) });
    if (path.endsWith("/pulls/7")) return JSON.stringify(pr());
    const m = path.match(/check-runs\?per_page=100&page=(\d+)/);
    if (m) return JSON.stringify({ total_count: totalCount, check_runs: all.slice((m[1] - 1) * 100, m[1] * 100) });
    if (path.endsWith("/status")) return JSON.stringify(statusBody);
    throw new Error(`unexpected ${args}`);
  };
  return { gh, calls, sleep: async () => {}, verifyReceipt: () => ({ ok: true }), stateDir: newStateDir() };
}
const many = (n, failAt = -1) => Array.from({ length: n }, (_, i) => run(`c${i}`, "completed", i === failAt ? "failure" : "success"));

await t("2페이지의 실패 체크도 잡아 병합하지 않는다", async () => {
  const f = pagedFake(many(150, 120));
  assert.equal((await finishPr(base, f)).stopped_reason, "check_failed");
  assert.equal(merges(f).length, 0);
});

await t("101개 이상 전부 성공이면 병합", async () => {
  const f = pagedFake(many(150));
  assert.equal((await finishPr(base, f)).merged, true);
});

await t("total_count와 읽은 개수가 다르면 병합하지 않는다", async () => {
  const f = pagedFake(many(100), 150);
  const r = await finishPr(base, f);
  assert.equal(r.stopped_reason, "api_error");
  assert.equal(merges(f).length, 0);
});

await t("total_count가 유한한 숫자가 아니면 병합하지 않는다", async () => {
  for (const bad of ["omit", null, "1", NaN, Infinity]) {
    const f = pagedFake(many(1), bad);
    if (bad === "omit") {
      const inner = f.gh;
      f.gh = (args) => {
        const out = inner(args);
        const o = JSON.parse(out);
        if ("total_count" in o) delete o.total_count;
        return JSON.stringify(o);
      };
    }
    const r = await finishPr(base, f);
    assert.equal(r.stopped_reason, "api_error", String(bad));
    assert.equal(merges(f).length, 0);
  }
});

await t("combined status가 pending이면 대기, failure면 중단", async () => {
  const st = (state) => ({ state, statuses: [{ context: "x", state: "success" }] });
  const f1 = pagedFake(many(1), 1, st("pending"));
  assert.equal((await finishPr(base, f1)).stopped_reason, "timeout");
  assert.equal(merges(f1).length, 0);
  const f2 = pagedFake(many(1), 1, st("failure"));
  assert.equal((await finishPr(base, f2)).stopped_reason, "check_failed");
  assert.equal(merges(f2).length, 0);
  assert.equal((await finishPr(base, pagedFake(many(1), 1, st("success")))).merged, true);
});

await t("RPL-342: 제목에 Jira 키가 있으면 병합 결과에 후속 안내가 붙는다", async () => {
  const f = fake({ prs: [pr({ title: "fix(x): 설명 RPL-342" })], runs: [[run("ci", "completed", "success")]] });
  const r = await finishPr(base, f);
  assert.equal(r.merged, true);
  assert.deepEqual(r.jira_followup, { key: "RPL-342", action: "transition_to_done_required" });
  assert.match(renderText(r), /Jira 후속: RPL-342/);
  assert.equal(exitCodeFor(r), 0);
  assert.equal(merges(f).length, 1);
  assert.ok(f.calls.every((c) => !/jira/i.test(c.join(" "))), "Jira를 호출하지 않는다");
});

await t("RPL-342: 제목에 키가 없으면 필드가 없다", async () => {
  const f = fake({ prs: [pr({ title: "chore: 키 없음" })], runs: [[run("ci", "completed", "success")]] });
  const r = await finishPr(base, f);
  assert.equal(r.merged, true);
  assert.equal("jira_followup" in r, false);
  assert.doesNotMatch(renderText(r), /Jira 후속/);
});

await t("RPL-342: 병합 실패 경로에는 후속 안내가 없고 종료 코드는 그대로다", async () => {
  const f = fake({ prs: [pr({ title: "x RPL-342" })], runs: [[run("ci", "completed", "failure")]] });
  const r = await finishPr(base, f);
  assert.equal(r.stopped_reason, "check_failed");
  assert.equal("jira_followup" in r, false);
  assert.equal(exitCodeFor(r), EXIT.check_failed);
});

// ---- RPL-467: GitHub API 한도 대응 ----
// gh api -i 출력 흉내: 상태줄 + 헤더 + 빈 줄 + 본문. 실제 gh는 304·4xx에서 exit 1 과 함께 이 출력을 stdout 으로 낸다.
const httpOut = (status, headers, body = "") =>
  [`HTTP/2.0 ${status} X`, ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`)].join("\r\n") + "\r\n\r\n" + body;
const ghErr = (status, headers, body, stderr) => {
  const e = new Error(stderr ?? `gh: HTTP ${status}`);
  e.stdout = httpOut(status, headers, body);
  return e;
};
const RESET_EPOCH = 1796789146;
const RESET_ISO = new Date(RESET_EPOCH * 1000).toISOString();
const json = (o) => JSON.stringify(o);
const runsBody = (list) => json({ total_count: list.length, check_runs: list });
const noStatus = () => httpOut(200, {}, json({ statuses: [] }));

// 호출 순서대로 응답을 고르는 가짜 gh. 함수가 throw 하면 실패 응답으로 취급한다.
function scripted({ pr: prFn, runs: runsFn, statuses = noStatus, merge, stateDir = newStateDir() }) {
  const calls = [];
  const sleeps = [];
  const counts = { pr: 0, runs: 0, status: 0 };
  const gh = (args) => {
    calls.push(args);
    const urlPath = args[args.length - 1];
    if (args[1] === "-X") return merge ? merge(args) : json({ merged: true, sha: "c".repeat(40) });
    if (urlPath.endsWith("/pulls/7")) return prFn(counts.pr++, args);
    if (urlPath.includes("/check-runs")) return runsFn(counts.runs++, args);
    if (urlPath.endsWith("/status")) return statuses(counts.status++, args);
    throw new Error(`unexpected ${args}`);
  };
  return { gh, calls, sleeps, sleep: async (ms) => { sleeps.push(ms); }, verifyReceipt: () => ({ ok: true }), stateDir };
}
const mergeOf = (f) => f.calls.filter((c) => c[1] === "-X");
const dirFiles = (d) => (existsSync(d) ? readdirSync(d) : []);

await t("RPL-467 간격: 남은 한도 80%면 기본 30초를 유지한다", async () => {
  const f = scripted({
    pr: () => httpOut(200, { "x-ratelimit-remaining": "4000", "x-ratelimit-limit": "5000" }, json(pr())),
    runs: (i) => httpOut(200, { "x-ratelimit-remaining": "4000", "x-ratelimit-limit": "5000" },
      runsBody([run("ci", i < 2 ? "in_progress" : "completed", i < 2 ? null : "success")])),
  });
  const r = await finishPr(base, f);
  assert.equal(r.merged, true);
  assert.deepEqual(f.sleeps, [30000, 30000]);
});

await t("RPL-467 간격: 남은 한도 40%면 간격을 두 배(60초)로 늘린다", async () => {
  const f = scripted({
    pr: () => httpOut(200, { "x-ratelimit-remaining": "2000", "x-ratelimit-limit": "5000" }, json(pr())),
    runs: (i) => httpOut(200, { "x-ratelimit-remaining": "2000", "x-ratelimit-limit": "5000" },
      runsBody([run("ci", i < 2 ? "in_progress" : "completed", i < 2 ? null : "success")])),
  });
  const r = await finishPr({ ...base, timeoutMin: 5 }, f); // 60초 간격 두 번이 들어가도록 제한 시간을 넉넉히 준다
  assert.equal(r.merged, true);
  assert.deepEqual(f.sleeps, [60000, 60000]);
});

await t("RPL-467 간격: 10분을 넘긴 pending은 천천히 늘리되 120초를 넘지 않는다", async () => {
  const f = scripted({
    pr: () => httpOut(200, {}, json(pr())),
    runs: () => runsBody([run("ci", "in_progress")]),
  });
  const r = await finishPr({ ...base, timeoutMin: 60 }, f);
  assert.equal(r.stopped_reason, "timeout");
  assert.equal(f.sleeps[0], 30000);
  assert.ok(f.sleeps.includes(45000), "600초 뒤에는 ×1.5 간격을 쓴다");
  assert.ok(f.sleeps.every((ms) => ms <= 120000), "120초 상한");
  assert.equal(mergeOf(f).length, 0);
});

await t("RPL-467 간격: 순수 정책 함수 값 확인", async () => {
  assert.equal(adaptiveIntervalSec(30, 0.8, 0), 30);
  assert.equal(adaptiveIntervalSec(30, 0.3, 0), 60);
  assert.equal(adaptiveIntervalSec(30, null, 0), 30);
  assert.equal(adaptiveIntervalSec(90, 0.3, 0), 120, "두 배도 120초 상한");
  assert.equal(adaptiveIntervalSec(200, 0.3, 0), 200, "사용자 기본값이 120보다 크면 존중");
  assert.equal(adaptiveIntervalSec(30, null, 700), 45);
  assert.equal(adaptiveIntervalSec(30, 0.3, 700), 90);
});

await t("RPL-467 한도: 남은 한도 10% 미만이면 rate_limited(25)로 멈추고 reset_at을 준다, 병합 안 함", async () => {
  const f = scripted({
    pr: () => httpOut(200, { "x-ratelimit-remaining": "400", "x-ratelimit-limit": "5000", "x-ratelimit-reset": String(RESET_EPOCH) }, json(pr())),
    runs: () => runsBody([run("ci", "completed", "success")]),
  });
  const r = await finishPr(base, f);
  assert.equal(r.stopped_reason, "rate_limited");
  assert.equal(r.reset_at, RESET_ISO);
  assert.equal(exitCodeFor(r), EXIT.rate_limited);
  assert.equal(EXIT.rate_limited, 25);
  assert.equal(mergeOf(f).length, 0);
  assert.match(renderText(r), /재개 가능 시각/);
});

await t("RPL-467 한도: 다른 중단 사유에는 reset_at 필드가 없다", async () => {
  const f = scripted({ pr: () => httpOut(200, {}, json(pr())), runs: () => runsBody([run("ci", "completed", "failure")]) });
  const r = await finishPr(base, f);
  assert.equal(r.stopped_reason, "check_failed");
  assert.equal("reset_at" in r, false);
});

await t("RPL-467 한도: 403 + remaining 0 은 rate_limited, 권한 403은 api_error", async () => {
  const limited = scripted({
    pr: () => { throw ghErr(403, { "x-ratelimit-remaining": "0", "x-ratelimit-limit": "5000", "x-ratelimit-reset": String(RESET_EPOCH) },
      json({ message: "API rate limit exceeded" }), "gh: API rate limit exceeded (HTTP 403)"); },
    runs: () => runsBody([]),
  });
  const r1 = await finishPr(base, limited);
  assert.equal(r1.stopped_reason, "rate_limited");
  assert.equal(r1.reset_at, RESET_ISO);
  const denied = scripted({
    pr: () => { throw ghErr(403, { "x-ratelimit-remaining": "4000", "x-ratelimit-limit": "5000" },
      json({ message: "Resource not accessible by integration" }), "gh: Resource not accessible by integration (HTTP 403)"); },
    runs: () => runsBody([]),
  });
  const r2 = await finishPr(base, denied);
  assert.equal(r2.stopped_reason, "api_error");
  assert.equal("reset_at" in r2, false);
});

await t("RPL-467 한도: 429 Retry-After는 rate_limited이고 reset_at은 지금 + Retry-After 초", async () => {
  const f = scripted({
    pr: () => { throw ghErr(429, { "retry-after": "60" }, "{}", "gh: You have exceeded a secondary rate limit (HTTP 429)"); },
    runs: () => runsBody([]),
  });
  const before = Date.now();
  const r = await finishPr(base, f);
  assert.equal(r.stopped_reason, "rate_limited");
  const delta = Date.parse(r.reset_at) - before;
  assert.ok(delta >= 55000 && delta <= 65000, `reset_at 차이 ${delta}`);
});

await t("RPL-467 한도: 헤더 없이 stderr의 2차 한도 문구만 있어도 rate_limited, reset_at은 null", async () => {
  const f = scripted({
    pr: () => { throw new Error("HTTP 403: You have exceeded a secondary rate limit"); },
    runs: () => runsBody([]),
  });
  const r = await finishPr(base, f);
  assert.equal(r.stopped_reason, "rate_limited");
  assert.equal(r.reset_at, null);
});

for (const throwOn304 of [false, true]) {
  await t(`RPL-467 ETag: 두 번째 조회는 If-None-Match를 보내고 304면 캐시 본문을 쓴다(${throwOn304 ? "exit 1 형태" : "exit 0 형태"})`, async () => {
    const etag = 'W/"e1"';
    const f = scripted({
      pr: () => httpOut(200, {}, json(pr())),
      runs: (i) => {
        if (i === 0) return httpOut(200, { etag }, runsBody([run("ci", "in_progress")]));
        if (i === 1) {
          const out = httpOut(304, { etag }, "");
          if (throwOn304) { const e = new Error("gh: HTTP 304"); e.stdout = out; throw e; }
          return out;
        }
        return httpOut(200, {}, runsBody([run("ci", "completed", "success")]));
      },
    });
    const r = await finishPr(base, f);
    const runCalls = f.calls.filter((c) => c.some((a) => String(a).includes("/check-runs")));
    assert.equal(runCalls.length, 3);
    assert.ok(runCalls[1].includes(`If-None-Match: ${etag}`), "두 번째 호출에 If-None-Match");
    assert.equal(r.merged, true, "304 뒤 캐시된 in_progress 본문으로 pending 판정 후 다음 조회에서 성공");
    assert.equal(f.sleeps.length, 2);
  });
}

await t("RPL-467 merge-method: 기본 rebase, squash/merge 지정, 잘못된 값은 거부", async () => {
  assert.equal(parseArgs(["--repo", "o/r", "--pr", "7", "--sha", SHA]).mergeMethod, "rebase");
  assert.equal(parseArgs(["--repo", "o/r", "--pr", "7", "--sha", SHA, "--merge-method", "squash"]).mergeMethod, "squash");
  assert.throws(() => parseArgs(["--repo", "o/r", "--pr", "7", "--sha", SHA, "--merge-method", "ff"]), /merge-method/);
  const f = fake({ prs: [pr()], runs: [[run("ci", "completed", "success")]] });
  const r = await finishPr({ ...base, mergeMethod: "squash" }, f);
  assert.equal(r.merged, true);
  assert.ok(mergeOf(f)[0].includes("merge_method=squash"));
});

await t("RPL-467 잠금: 살아 있는 보유자의 결과가 있으면 API를 부르지 않고 그 결과를 돌려준다", async () => {
  const f = scripted({ pr: () => { throw new Error("must not call"); }, runs: () => { throw new Error("must not call"); } });
  const dir = f.stateDir;
  const holder = { pid: 4242, started_at: new Date().toISOString(), run_id: "R1", dry_run: false };
  writeFileSync(lockPathFor(dir, base), JSON.stringify(holder));
  writeFileSync(resultPathFor(dir, base, "R1"), JSON.stringify({ pr: 7, reviewed_sha: SHA, checks: [], merged: false, merge_sha: null, stopped_reason: "check_failed", message: "체크 실패: x" }));
  const r = await finishPr(base, { ...f, isAlive: (pid) => pid === 4242 });
  assert.equal(r.stopped_reason, "check_failed");
  assert.equal(exitCodeFor(r), EXIT.check_failed);
  assert.equal(f.calls.length, 0, "중복 호출 없음");
  assert.equal(JSON.parse(readFileSync(lockPathFor(dir, base), "utf8")).run_id, "R1", "남의 잠금은 건드리지 않는다");
});

await t("RPL-467 잠금: 보유자가 죽었으면 잠금을 이어받아 정상 진행하고 끝나면 잠금을 지운다", async () => {
  const f = scripted({
    pr: () => httpOut(200, {}, json(pr())),
    runs: () => runsBody([run("ci", "completed", "success")]),
  });
  writeFileSync(lockPathFor(f.stateDir, base), JSON.stringify({ pid: 999999, started_at: "x", run_id: "OLD", dry_run: false }));
  const r = await finishPr(base, { ...f, isAlive: () => false });
  assert.equal(r.merged, true);
  assert.equal(dirFiles(f.stateDir).filter((x) => x.endsWith(".lock")).length, 0, "종료 시 잠금 제거");
});

await t("RPL-467 잠금: 살아 있는 보유자가 시간 안에 결과를 쓰지 않으면 timeout으로 끝나고 남의 잠금은 그대로 둔다", async () => {
  const f = scripted({ pr: () => { throw new Error("must not call"); }, runs: () => { throw new Error("x"); } });
  writeFileSync(lockPathFor(f.stateDir, base), JSON.stringify({ pid: 4242, started_at: "x", run_id: "R2", dry_run: false }));
  const r = await finishPr({ ...base, timeoutMin: 1 }, { ...f, isAlive: () => true });
  assert.equal(r.stopped_reason, "timeout");
  assert.equal(exitCodeFor(r), EXIT.timeout);
  assert.equal(f.calls.length, 0);
  assert.ok(existsSync(lockPathFor(f.stateDir, base)));
});

await t("RPL-467 잠금: 보유자가 dry-run이면 실제 병합 실행은 그 결과를 쓰지 않고 스스로 진행한다", async () => {
  const f = scripted({
    pr: () => httpOut(200, {}, json(pr())),
    runs: () => runsBody([run("ci", "completed", "success")]),
  });
  writeFileSync(lockPathFor(f.stateDir, base), JSON.stringify({ pid: 4242, started_at: "x", run_id: "R3", dry_run: true }));
  // 첫 대기 때 보유자가 결과를 쓰고 잠금을 푼다고 가정한다.
  const origSleep = f.sleep;
  f.sleep = async (ms) => {
    writeFileSync(resultPathFor(f.stateDir, base, "R3"), JSON.stringify({ pr: 7, reviewed_sha: SHA, checks: [], merged: false, merge_sha: null, stopped_reason: null, dry_run: true }));
    rmSync(lockPathFor(f.stateDir, base));
    await origSleep(ms);
  };
  const r = await finishPr(base, { ...f, isAlive: () => true });
  assert.equal(r.merged, true);
  assert.equal(mergeOf(f).length, 1);
});

await t("RPL-467 잠금: 실행 결과(중단 포함)를 상태 디렉터리에 남기고 잠금은 지운다", async () => {
  const f = scripted({ pr: () => httpOut(200, {}, json(pr())), runs: () => runsBody([run("ci", "completed", "failure")]) });
  const r = await finishPr(base, f);
  assert.equal(r.stopped_reason, "check_failed");
  const files = dirFiles(f.stateDir);
  assert.equal(files.filter((x) => x.endsWith(".lock")).length, 0);
  assert.equal(files.filter((x) => x.endsWith(".result.json")).length, 1);
  assert.equal(files.filter((x) => x.endsWith(".tmp")).length, 0, "임시 파일이 남지 않는다");
});

await t("RPL-467 잠금: 예상하지 못한 예외는 그대로 던지고 잠금은 지운다", async () => {
  const f = scripted({ pr: () => httpOut(200, {}, json(pr())), runs: () => runsBody([]) });
  f.verifyReceipt = () => { throw new Error("boom"); };
  await assert.rejects(finishPr(base, f), /boom/);
  assert.equal(dirFiles(f.stateDir).filter((x) => x.endsWith(".lock")).length, 0);
});

await t("RPL-467 파서: gh -i 출력의 상태·헤더·본문을 나누고, 헤더가 없으면 본문 그대로 본다", async () => {
  const p = parseGhOutput(httpOut(200, { "X-RateLimit-Remaining": "7" }, '{"a":1}'));
  assert.equal(p.status, 200);
  assert.equal(p.headers["x-ratelimit-remaining"], "7");
  assert.equal(p.body, '{"a":1}');
  assert.deepEqual(parseGhOutput('{"a":2}'), { status: null, headers: {}, body: '{"a":2}' });
});

console.log(`pr-finish: ${n} tests passed`);
