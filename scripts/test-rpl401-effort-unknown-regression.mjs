#!/usr/bin/env node
// RPL-401 회귀 테스트: 검수자의 실제 추론 강도(effort)가 UNKNOWN 이어도 병합 가드가 차단 사유로 쓰지 않는지 고정한다.
// 배경: Foundation #141 은 구버전 설치본(master 끝 1c1feb9, 2026-12-14 시점)의 옛 영수증 명령이 "강도 UNKNOWN → EVIDENCE_INSUFFICIENT" 로 막았다. 현재 가드에는 그 분기가 없다(제거 3940c81).
// 이 테스트는 Owner 결정(2026-12-21, D1~D6)을 고정한다.
// - D2: 검수자의 실제 추론 강도는 병합 차단 조건이 아니다. 관측하지 못하면 UNKNOWN 으로 기록한다. 그 사실만으로 검수 결과를 낮추지 않고, UNKNOWN 을 확인됨이나 PASS 로 바꿔 적지도 않는다. HEAD 고정·독립 검수·필수 CI·Owner 확인 조건은 그대로다.
// - 기존 경계(고정 HEAD·독립 Writer/Reviewer·필수 검수 기록·Owner 확인 경로·rebase·SHA 고정)는 그대로 유지한다.
// - 영수증·nonce·binding 체계는 부활시키지 않는다.
// 네트워크·GitHub 에 닿지 않는다. 모든 GitHub 사실은 주입한다.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_POLICY_PATH, loadBranchPolicy, loadDeltaPolicy, verifyMergeBoundary } from "./lib/merge-boundary.mjs";
import { evaluateMergeBoundaryGuard } from "./lib/merge-boundary-guard.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = "ranikun-labs/oh-my-ai";
const PR = 141;
const HEAD = "c".repeat(40);
const OLD = "d".repeat(40);
const BASE_SHA = "e".repeat(40);
const AUTHOR = "ai-writer-1";
const PROTECTED = "scripts/lib/jira-tracking-guard.mjs";
const DOC_FILES = ["docs/context/x.md"];
const EFFORT_WORDS = /effort|강도|receipt|영수증|nonce|binding|EVIDENCE_INSUFFICIENT|UNKNOWN/i;

const policy = loadDeltaPolicy(DEFAULT_POLICY_PATH, { trust: "file" });
const file = loadBranchPolicy(DEFAULT_POLICY_PATH, { trust: "file" });
const withReview = (mode, extra = {}) => ({
  ...file,
  reviewMode: { default: mode, repos: {} },
  ownerApproval: extra.logins ? { repos: { [REPO]: { logins: extra.logins } } } : file.ownerApproval,
});
const facts = (files = DOC_FILES, over = {}) => ({ headSha: HEAD, baseRef: "dev", baseSha: BASE_SHA, files, prAuthor: AUTHOR, ...over });
// RPL-629: 가드가 통합 브랜치 대상에서도 체크를 읽으므로 체크 사실을 주입한다(기대값은 그대로).
const GREEN = { total_count: 1, check_runs: [{ name: "test", status: "completed", conclusion: "success" }] };
const verify = (o) => verifyMergeBoundary({ repo: REPO, pr: PR, sha: HEAD, base: "dev", baseSha: BASE_SHA, policy, cwd: "/nonexistent", listChecks: () => GREEN, ...o });
const hook = (command) => ({ tool_name: "Bash", cwd: "/nonexistent", tool_input: { command } });
const mergeCmd = ({ method = "rebase", sha = HEAD } = {}) => {
  const parts = [`gh api -X PUT repos/${REPO}/pulls/${PR}/merge`];
  if (method !== null) parts.push(`-f merge_method=${method}`);
  if (sha !== null) parts.push(`-f sha=${sha}`);
  return parts.join(" ");
};
const guard = (command, deps) => evaluateMergeBoundaryGuard(hook(command), {}, { delta: policy.delta, resolveBaseSha: () => BASE_SHA, listChecks: () => GREEN, ...deps });
const denyReason = (out) => out?.hookSpecificOutput?.permissionDecisionReason ?? "";
const noEffortWords = (text, label) => assert.doesNotMatch(String(text), EFFORT_WORDS, `${label} 사유에 effort·강도·영수증 계열 문구가 있으면 안 된다: ${text}`);

// 검수 기록 코멘트 본문. 값을 null 로 주면 그 줄을 뺀다. extraLines 로 #141 식 보조 줄을 더한다.
const record = (over = {}, extraLines = []) => {
  const f = { Review: "MERGE_READY", HEAD, Writer: "ai-writer-1", Reviewer: "ai-reviewer-1", ...over };
  const lines = [
    f.Review === null ? null : `Review: ${f.Review}`,
    f.HEAD === null ? null : `HEAD: ${f.HEAD}`,
    f.Writer === null ? null : `Writer: ${f.Writer}`,
    f.Reviewer === null ? null : `Reviewer: ${f.Reviewer}`,
    "Findings: BLOCKER 0 / MAJOR 0 / MINOR 0 — 핵심 없음",
    "CI: run 1 success",
    ...extraLines,
  ];
  return { body: lines.filter((l) => l !== null).join("\n"), author_association: "MEMBER" };
};
const EFFORT_UNKNOWN_LINES = ["Effort: 요청 medium / 실제 UNKNOWN (런타임에서 관측하지 못함)"];
const comment = (c) => ({ body: c.body, author_association: c.author_association ?? "MEMBER" });
const review = (login, state, commit = HEAD) => ({ user: { login }, state, commit_id: commit });

let n = 0;
const ok = (name) => { n++; console.log(`ok - ${name}`); };
const denials = [];

// 1. #141 형태: advisory 저장소, base dev, rebase, 전체 SHA 고정, Owner 확인 경로 없음 → 허용. 검수 코멘트를 읽지도 않는다.
{
  const bp = withReview("advisory");
  const out = guard(mergeCmd(), {
    branchPolicy: bp,
    resolveBase: () => "dev",
    prFacts: () => facts(),
    listComments: () => { throw new Error("advisory 는 검수 코멘트를 읽지 않아야 한다"); },
    listReviews: () => { throw new Error("Owner 확인 경로가 없으면 리뷰를 읽지 않아야 한다"); },
  });
  assert.equal(out, null, JSON.stringify(out));
  ok("#141 형태(advisory, dev, rebase, 전체 SHA, Owner 경로 없음): 실제 effort UNKNOWN 이어도 허용한다");
}

// 2. 같은 조건을 required 로 바꾸고 같은 HEAD 의 MERGE_READY 기록(Writer≠Reviewer, effort UNKNOWN 줄 포함) → 허용.
{
  const bp = withReview("required");
  const comments = [comment(record({}, EFFORT_UNKNOWN_LINES))];
  const out = guard(mergeCmd(), { branchPolicy: bp, resolveBase: () => "dev", prFacts: () => facts(), listComments: () => comments });
  assert.equal(out, null, JSON.stringify(out));
  const v = verify({ branchPolicy: bp, facts: facts(), listReviews: () => [], listComments: () => comments });
  assert.equal(v.ok, true, v.message);
  ok("required + 같은 HEAD MERGE_READY + Writer≠Reviewer + 실제 effort UNKNOWN: 허용한다(effort 는 사유가 아니다)");
}

// 2b. required + Owner 확인 경로 포함 + 같은 HEAD 의 신뢰 Owner APPROVED + 같은 HEAD MERGE_READY(effort UNKNOWN 표기) → 허용.
{
  const bp = withReview("required", { logins: ["owner1"] });
  const comments = [comment(record({}, EFFORT_UNKNOWN_LINES))];
  const v = verify({ branchPolicy: bp, facts: facts([PROTECTED]), listReviews: () => [review("owner1", "APPROVED")], listComments: () => comments });
  assert.equal(v.ok, true, v.message);
  const out = guard(mergeCmd(), {
    branchPolicy: bp, resolveBase: () => "dev", prFacts: () => facts([PROTECTED]), listComments: () => comments,
    listReviews: () => [review("owner1", "APPROVED")],
  });
  assert.equal(out, null, JSON.stringify(out));
  ok("required + Owner 확인 경로 + 같은 HEAD 의 Owner APPROVED + 같은 HEAD MERGE_READY(effort UNKNOWN): 허용한다");
}

// 3. 음성 대조: 경계는 그대로 차단한다. 각 사유에 effort·강도·영수증 문구가 없어야 한다.
{
  const bp = withReview("required");
  const run = (comments, over = {}) => verify({ branchPolicy: bp, facts: facts(), listReviews: () => [], listComments: () => comments, ...over });

  let r = run([comment(record({ HEAD: OLD }))]);
  assert.equal(r.ok, false);
  assert.match(r.message, /같은 HEAD/);
  noEffortWords(r.message, "(a) HEAD 다른 기록뿐");
  denials.push(r.message);
  ok("음성 (a): required 에서 HEAD 가 다른 기록뿐이면 차단한다(사유에 effort 문구 없음)");

  r = run([comment(record({ Writer: "ai-same", Reviewer: "AI-SAME" }))]);
  assert.equal(r.ok, false);
  assert.match(r.message, /Writer 와 Reviewer 가 같습니다/);
  noEffortWords(r.message, "(b) Writer==Reviewer");
  denials.push(r.message);
  ok("음성 (b): Writer==Reviewer(대소문자 무시)면 차단한다");

  r = run([comment(record({ Review: "CHANGES_REQUIRED" }))]);
  assert.equal(r.ok, false);
  assert.match(r.message, /MERGE_READY 가 아닙니다/);
  noEffortWords(r.message, "(c) CHANGES_REQUIRED");
  denials.push(r.message);
  ok("음성 (c): 같은 HEAD 의 마지막 기록이 CHANGES_REQUIRED 면 차단한다");

  // (d) 병합 방식·SHA 고정은 가드에서 거부한다(verify 이전 단계).
  const merge = guard(mergeCmd({ method: "merge" }), { branchPolicy: bp, resolveBase: () => "dev", prFacts: () => facts(), listComments: () => [comment(record())] });
  assert.ok(merge, "merge_method=merge(순수 동기화 아님)는 차단이어야 한다");
  assert.equal(merge.hookSpecificOutput.permissionDecision, "deny");
  assert.match(denyReason(merge), /merge_method=rebase만 허용합니다/);
  noEffortWords(denyReason(merge), "(d) merge_method 위반");
  denials.push(denyReason(merge));
  const noMethod = guard(mergeCmd({ method: null }), { branchPolicy: bp, resolveBase: () => "dev", prFacts: () => facts(), listComments: () => [comment(record())] });
  assert.ok(noMethod, "merge_method 생략은 차단이어야 한다");
  assert.match(denyReason(noMethod), /merge_method=rebase만 허용합니다/);
  noEffortWords(denyReason(noMethod), "(d) merge_method 생략");
  denials.push(denyReason(noMethod));
  const noSha = guard(mergeCmd({ sha: null }), { branchPolicy: bp, resolveBase: () => "dev", prFacts: () => facts(), listComments: () => [comment(record())] });
  assert.ok(noSha, "SHA 미고정은 차단이어야 한다");
  assert.equal(noSha.hookSpecificOutput.permissionDecision, "deny");
  assert.match(denyReason(noSha), /SHA 고정 병합 규칙 위반/);
  noEffortWords(denyReason(noSha), "(d) SHA 미고정");
  denials.push(denyReason(noSha));
  ok("음성 (d): merge_method 가 rebase 가 아니거나 생략, SHA 미고정이면 차단한다(사유에 effort 문구 없음)");

  // (e) Owner 확인 경로 포함 → Owner APPROVED 요구. 승인 없이는 AI 병합 거부.
  const bpOwner = withReview("required", { logins: ["owner1"] });
  r = verify({ branchPolicy: bpOwner, facts: facts([PROTECTED]), listReviews: () => [], listComments: () => [comment(record())] });
  assert.equal(r.ok, false);
  assert.match(r.message, /Owner APPROVED 가 필요/);
  noEffortWords(r.message, "(e) Owner 확인 경로");
  denials.push(r.message);
  ok("음성 (e): Owner 확인 경로가 바뀌면 같은 HEAD 의 Owner APPROVED 를 요구한다(검수 기록만으로 통과하지 않는다)");
}

// 4. 전체 검수(R1, 옛 HEAD)와 Delta 검수(새 HEAD)의 공존. 코멘트 기반이라 서로 덮어쓰지 않는다.
{
  const bp = withReview("required");
  const r1 = comment(record({ HEAD: OLD, Writer: "ai-writer-1", Reviewer: "ai-reviewer-1" }));
  const delta = comment(record({ Writer: "ai-writer-1", Reviewer: "ai-reviewer-2" }, EFFORT_UNKNOWN_LINES));
  const snapshot = JSON.stringify([r1, delta]);
  const comments = [r1, delta];

  let v = verify({ branchPolicy: bp, facts: facts(), listReviews: () => [], listComments: () => comments });
  assert.equal(v.ok, true, v.message);
  assert.equal(JSON.stringify(comments), snapshot, "검증이 코멘트 배열·본문을 바꾸면 안 된다");
  ok("(a) R1(옛 HEAD) + Delta(새 HEAD) 공존: 새 HEAD 병합 허용, R1 은 지워지거나 바뀌지 않는다");

  const reversed = [delta, r1];
  v = verify({ branchPolicy: bp, facts: facts(), listReviews: () => [], listComments: () => reversed });
  assert.equal(v.ok, true, v.message);
  ok("(a') 코멘트 순서를 뒤집어도(옛 HEAD 가 나중) 같은 HEAD 기록만 보므로 허용한다");

  v = verify({ branchPolicy: bp, facts: facts(), listReviews: () => [], listComments: () => [comment(record()), comment(record({ Writer: "ai-writer-1", Reviewer: "ai-reviewer-2" }))] });
  assert.equal(v.ok, true, v.message);
  ok("(b) 같은 HEAD 에 R1 MERGE_READY 뒤 Delta MERGE_READY: 허용한다");

  v = verify({ branchPolicy: bp, facts: facts(), listReviews: () => [], listComments: () => [comment(record()), comment(record({ Review: "CHANGES_REQUIRED" }))] });
  assert.equal(v.ok, false);
  assert.match(v.message, /MERGE_READY 가 아닙니다/);
  noEffortWords(v.message, "(c) 같은 HEAD 뒤 CHANGES_REQUIRED");
  denials.push(v.message);
  ok("(c) 같은 HEAD 에 MERGE_READY 뒤 CHANGES_REQUIRED: 차단한다(이전 MERGE_READY 로 덮어쓰지 않는다)");
}

// 5. 영수증 체계 부활 금지: 병합 판정 경로가 review-receipt 계열을 import 하지 않고 EVIDENCE_INSUFFICIENT 를 쓰지 않는다.
{
  for (const rel of ["lib/merge-boundary-guard.mjs", "lib/merge-boundary.mjs"]) {
    const src = fs.readFileSync(path.join(HERE, rel), "utf8");
    assert.doesNotMatch(src, /from\s+["'][^"']*receipt[^"']*["']/i, `${rel} 가 receipt 모듈을 import 하면 안 된다`);
    assert.doesNotMatch(src, /import\s*\(\s*["'][^"']*receipt/i, `${rel} 가 receipt 모듈을 동적으로 import 하면 안 된다`);
    assert.doesNotMatch(src, /EVIDENCE_INSUFFICIENT/, `${rel} 에 EVIDENCE_INSUFFICIENT 가 있으면 안 된다`);
  }
  ok("영수증 체계 부활 없음: merge-boundary-guard.mjs·merge-boundary.mjs 가 receipt 모듈을 import 하지 않고 EVIDENCE_INSUFFICIENT 를 쓰지 않는다");
}

// 6. 거부 사유 전체에 effort·영수증 계열 문구가 없음을 한 번 더 고정한다.
assert.ok(denials.length >= 7, `거부 사유 표본이 부족하다: ${denials.length}`);
for (const d of denials) noEffortWords(d, "누적 거부 사유");
ok(`거부 사유 ${denials.length}건 모두 effort·강도·영수증 계열 문구가 없다`);

console.log(`test-rpl401-effort-unknown-regression: ${n} checks passed`);
