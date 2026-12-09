#!/usr/bin/env node
// RPL-330: pr-finish 테스트. 가짜 gh만 사용하며 실제 GitHub에는 접근하지 않는다.
import assert from "node:assert/strict";
import { finishPr, parseArgs, exitCodeFor, renderText, EXIT } from "./pr-finish.mjs";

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
  return { gh, calls, sleep: async () => { slept++; }, slept: () => slept, verifyReceipt: () => ({ ok: true }) };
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
  return { gh, calls, sleep: async () => {}, verifyReceipt: () => ({ ok: true }) };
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

// RPL-460: 강도 증거 부족(EVIDENCE_INSUFFICIENT)은 일반 검수 거부(23)와 구분되는 전용 종료 코드로 보고된다. 알 수 없는 사유로 묻히지 않는다.
{
  const r = { pr: 7, reviewed_sha: SHA, merged: false, merge_sha: null, stopped_reason: "review_receipt_evidence_insufficient" };
  assert.equal(exitCodeFor(r), EXIT.review_receipt_evidence_insufficient);
  assert.equal(EXIT.review_receipt_evidence_insufficient, 25);
  assert.notEqual(EXIT.review_receipt_evidence_insufficient, EXIT.review_receipt_insufficient);
  n++; console.log("ok - RPL-460: 증거 부족 사유는 전용 종료 코드 25로 보고된다");
}

console.log(`pr-finish: ${n} tests passed`);
