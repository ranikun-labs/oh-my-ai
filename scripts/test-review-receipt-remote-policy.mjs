#!/usr/bin/env node
// RPL-401 D2 (1단계 재현): 서버 검증이 검수자 등급 정책을 검사하지 않는 경로를 보여 준다.
// 현재 동작: 강도가 관측된 영수증(runtime_observed)이면 모델·제공자·강도 정책 검사를 건너뛰어(skipReviewerPolicy) 통과한다.
// 목표 동작(fail-closed): 정책 증명(policy_proof) 없이는 standard·gate 등급을 통과시키지 않는다.
// 네트워크·GitHub·실제 모델 정책·실제 승인 digest 를 쓰지 않는다. 모델 이름과 키는 모두 가짜다.
import assert from "node:assert/strict";
import { DEFAULT_POLICY_PATH, loadReviewPolicy } from "./lib/review-receipt.mjs";
import { REMOTE_MARKER, receiptChainHash, verifyRemoteReviewReceipts } from "./lib/review-receipt-remote.mjs";

const policy = loadReviewPolicy(DEFAULT_POLICY_PATH);
const REPO = "ranikun-labs/oh-my-ai";
const PR = 7;
const H1 = "a".repeat(40);
const FENCE = "```";
const at = (n) => `2026-12-10T00:00:${String(n).padStart(2, "0")}Z`;

// 강도가 관측된 full 영수증. 모델 이름은 가짜이며 정책 서열에 없다(정책이 있었다면 거부되어야 한다).
const receipt = (o = {}) => ({
  repo: REPO,
  pr: PR,
  head_sha: H1,
  verdict: "MERGE_READY",
  grade: "standard",
  reviewer_provider: "claude",
  reviewer_model: "fake-unlisted-model",
  reviewer_effort: "high",
  reviewer_effort_requested: "high",
  reviewer_effort_effective: "high",
  effort_evidence: "runtime_observed",
  round: 1,
  findings: { blocker: 0, major: 0, minor: 0 },
  reviewer_id: "fake-reviewer-a",
  writer_id: "fake-writer-b",
  recorded_at: at(1),
  prev_hash: null,
  ...o,
});

const comment = (r) => ({
  id: 100,
  user_login: "fake-bot",
  created_at: at(1),
  updated_at: at(1),
  body: [REMOTE_MARKER, "", `${FENCE}json`, JSON.stringify(r, null, 2), FENCE, ""].join("\n"),
});

// 저위험 허용 목록 안 파일(하한 low)이면 standard 영수증이 하한을 넘어 skip 경로까지 도달한다.
// src/app.ts 처럼 하한이 gate 인 경로는 standard 를 하한 단계에서 먼저 거부하므로 재현에 쓰지 않는다.
const verify = (r, changedFiles = ["docs/context/note.md"]) =>
  verifyRemoteReviewReceipts({
    comments: [comment(r)],
    repo: REPO,
    pr: PR,
    headSha: H1,
    changedFiles,
    policy,
    trustedLogins: ["fake-bot"],
  });

// FAIL 재현: 정책 증명이 없는 standard 영수증이 현재 통과한다. 목표는 거부(review_receipt_insufficient)다.
{
  const r = verify(receipt({ grade: "standard" }));
  assert.equal(r.ok, false, `정책 증명 없는 standard 영수증이 통과했다: ${r.message}`);
  assert.equal(r.stopped_reason, "review_receipt_insufficient");
  console.log("ok - 정책 증명 없는 standard 영수증은 거부한다");
}

// FAIL 재현: gate 등급도 같은 경로로 통과한다. 경계 파일(하한 gate)이라 하한은 충족한다. 목표는 거부다.
{
  const r = verify(receipt({ grade: "gate" }), ["src/app.ts"]);
  assert.equal(r.ok, false, `정책 증명 없는 gate 영수증이 통과했다: ${r.message}`);
  console.log("ok - 정책 증명 없는 gate 영수증은 거부한다");
}

// 회귀 가드: low 등급 영수증은 이 경로에서 기존대로 통과한다(기준을 낮추거나 올리지 않는다).
{
  const r = verify(receipt({ grade: "low", reviewer_model: "fake-unlisted-model" }));
  assert.equal(r.ok, true, r.message);
  console.log("ok - low 등급 관측 영수증은 기존대로 통과한다(회귀 가드)");
}

console.log("remote-policy: all checks passed");
