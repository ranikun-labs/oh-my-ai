#!/usr/bin/env node
// RPL-401: 서버 측 병합 검증 순수 판정(review-receipt-remote.mjs) 테스트.
// 네트워크·GitHub·실제 모델 정책을 쓰지 않는다. 픽스처 모델 이름은 모두 가짜다.
import assert from "node:assert/strict";
import { DEFAULT_POLICY_PATH, RECEIPT_REASON, checkReceipt, loadReviewPolicy } from "./lib/review-receipt.mjs";
import {
  REMOTE_MARKER,
  REMOTE_TRUST_MISSING,
  canonicalJson,
  extractReceiptFromBody,
  receiptChainHash,
  requiredFloorGrade,
  verifyRemoteReviewReceipts,
} from "./lib/review-receipt-remote.mjs";

const policy = loadReviewPolicy(DEFAULT_POLICY_PATH);
const REPO = "ranikun-labs/oh-my-ai";
const PR = 7;
const H1 = "a".repeat(40);
const H2 = "b".repeat(40);
const H3 = "c".repeat(40);
const FENCE = "```";

const at = (n) => `2026-12-09T00:00:${String(n).padStart(2, "0")}Z`;

// RPL-460: 강도 증거 필드 이름. 명시하지 않으면 "런타임이 요청 강도를 확인한" 영수증으로 만든다.
const EFFORT_KEYS = ["reviewer_effort_requested", "reviewer_effort_effective", "effort_evidence"];
// 픽스처 영수증(full). 가짜 검수자·작성자 이름만 쓴다.
const rc = (o = {}) => {
  const r = {
    repo: REPO,
    pr: PR,
    head_sha: H1,
    verdict: "MERGE_READY",
    grade: "gate",
    reviewer_provider: "claude",
    // RPL-401 D2: 서버는 gate·standard 관측 영수증을 공개 legacy 서열로 대조한다. 그래서 픽스처 모델은 legacy 서열의 공개 이름(opus)이다.
    reviewer_model: "opus",
    reviewer_effort: "high",
    round: 1,
    findings: { blocker: 0, major: 0, minor: 0 },
    reviewer_id: "fake-reviewer-a",
    writer_id: "fake-writer-b",
    recorded_at: at(1),
    ...o,
  };
  if (EFFORT_KEYS.some((k) => k in o)) return r;
  return { ...r, reviewer_effort_requested: r.reviewer_effort, reviewer_effort_effective: r.reviewer_effort, effort_evidence: "runtime_observed" };
};

// 직전 영수증의 정규 JSON 해시를 prev_hash 로 붙여 사슬을 만든다.
function chainOf(list) {
  const out = [];
  let prev = null;
  for (const r of list) {
    const withPrev = { ...r, prev_hash: prev };
    out.push(withPrev);
    prev = receiptChainHash(withPrev);
  }
  return out;
}

// 영수증 목록을 PR 코멘트 배열로 만든다. 시각은 목록 순서대로 증가한다.
function toComments(receipts, { editedIndex = -1 } = {}) {
  return receipts.map((r, i) => ({
    id: 100 + i,
    user_login: "fake-bot",
    created_at: at(i + 1),
    updated_at: i === editedIndex ? at(i + 50) : at(i + 1),
    body: [REMOTE_MARKER, "", `${FENCE}json`, JSON.stringify(r, null, 2), FENCE, ""].join("\n"),
  }));
}

const TRUSTED = ["fake-bot"];
const verify = (comments, o = {}) =>
  verifyRemoteReviewReceipts({ comments, repo: REPO, pr: PR, headSha: H1, changedFiles: ["src/app.ts"], policy, trustedLogins: TRUSTED, ...o });

// 신뢰 밖 작성자(가짜 이름)의 코멘트 한 개를 만든다.
const outsiderComment = (body, id = 900) => ({ id, user_login: "fake-outsider", created_at: at(40), updated_at: at(40), body });
const markerBody = (r) => [REMOTE_MARKER, "", `${FENCE}json`, JSON.stringify(r, null, 2), FENCE, ""].join("\n");

const expectFail = (res, reason) => {
  assert.equal(res.ok, false, `ok 이어야 하는데 실패: ${res.message}`);
  assert.equal(res.stopped_reason, reason, res.message);
  assert.equal(typeof res.message, "string");
};

let n = 0;
const t = (name, fn) => {
  fn();
  n++;
  console.log(`ok - ${name}`);
};

t("정상: 현재 HEAD의 gate full 영수증 1건이 통과한다", () => {
  const res = verify(toComments(chainOf([rc()])));
  assert.deepEqual(Object.keys(res).sort(), ["message", "ok", "stopped_reason"]);
  assert.equal(res.ok, true, res.message);
  assert.equal(res.stopped_reason, null);
});

t("정상: 같은 PR의 이전 full 위에 최신 HEAD delta(등급 유지)가 통과한다", () => {
  const delta = rc({ head_sha: H1, review_kind: "delta", base_sha: H2, delta_grade: "gate" });
  const res = verify(toComments(chainOf([rc({ head_sha: H2 }), delta])));
  assert.equal(res.ok, true, res.message);
});

t("영수증 없음: 코멘트가 비어 있으면 missing", () => {
  expectFail(verify([]), RECEIPT_REASON.missing);
});

t("영수증 없음: 마커와 무관한 코멘트만 있으면 missing", () => {
  const comments = [{ id: 1, user_login: "fake-bot", created_at: at(1), updated_at: at(1), body: "일반 코멘트" }];
  expectFail(verify(comments), RECEIPT_REASON.missing);
});

t("다른 repo: 영수증 repo가 요청과 다르면 mismatch", () => {
  expectFail(verify(toComments(chainOf([rc({ repo: "other-org/other-repo" })]))), RECEIPT_REASON.mismatch);
});

t("다른 PR: 영수증 PR 번호가 요청과 다르면 mismatch", () => {
  expectFail(verify(toComments(chainOf([rc({ pr: 8 })]))), RECEIPT_REASON.mismatch);
});

t("다른 SHA: 마지막 영수증이 현재 HEAD가 아니면 mismatch", () => {
  expectFail(verify(toComments(chainOf([rc({ head_sha: H2 })]))), RECEIPT_REASON.mismatch);
});

t("수정된 코멘트: updated_at이 created_at과 다르면 invalid", () => {
  expectFail(verify(toComments(chainOf([rc()]), { editedIndex: 0 })), RECEIPT_REASON.invalid);
});

t("BLOCKER 1: 통과 판정이어도 BLOCKER가 남으면 rejected", () => {
  expectFail(verify(toComments(chainOf([rc({ findings: { blocker: 1, major: 0, minor: 0 } })]))), RECEIPT_REASON.rejected);
});

t("MAJOR 1: MAJOR가 남으면 rejected", () => {
  expectFail(verify(toComments(chainOf([rc({ findings: { blocker: 0, major: 1, minor: 0 } })]))), RECEIPT_REASON.rejected);
});

t("하한보다 낮은 등급: 일반 코드 변경에 standard 영수증이면 insufficient", () => {
  expectFail(verify(toComments(chainOf([rc({ grade: "standard" })]))), RECEIPT_REASON.insufficient);
});

t("경계 경로 변경에 low 영수증이면 insufficient", () => {
  const res = verify(toComments(chainOf([rc({ grade: "low" })])), { changedFiles: ["config/review-policy.json"] });
  expectFail(res, RECEIPT_REASON.insufficient);
});

t(".github/workflows/ 변경에 high 영수증이면 gate 하한으로 insufficient", () => {
  const res = verify(toComments(chainOf([rc({ grade: "high" })])), { changedFiles: [".github/workflows/rules.yml"] });
  expectFail(res, RECEIPT_REASON.insufficient);
});

t(".github/workflows/ 변경에 gate 영수증이면 통과한다", () => {
  const res = verify(toComments(chainOf([rc()])), { changedFiles: [".github/workflows/rules.yml"] });
  assert.equal(res.ok, true, res.message);
});

t("같은 SHA delta: 기준 SHA가 현재 HEAD와 같으면 rejected", () => {
  const delta = rc({ head_sha: H1, review_kind: "delta", base_sha: H1, delta_grade: "gate" });
  expectFail(verify(toComments(chainOf([rc({ head_sha: H1 }), delta]))), RECEIPT_REASON.rejected);
});

t("최신 full이 아닌 base의 delta: 기준이 PR 최신 full이 아니면 insufficient", () => {
  const delta = rc({ head_sha: H1, review_kind: "delta", base_sha: H2, delta_grade: "gate" });
  const chain = chainOf([rc({ head_sha: H2 }), rc({ head_sha: H3 }), delta]);
  expectFail(verify(toComments(chain)), RECEIPT_REASON.insufficient);
});

t("prev_hash 불일치(중간 삭제): 가운데 영수증을 지우면 사슬이 끊겨 invalid", () => {
  const chain = chainOf([rc({ head_sha: H2 }), rc({ head_sha: H3 }), rc({ head_sha: H1 })]);
  const withoutMiddle = toComments([chain[0], chain[2]]);
  expectFail(verify(withoutMiddle), RECEIPT_REASON.invalid);
});

t("prev_hash 불일치(변조): 첫 영수증 prev_hash가 null이 아니면 invalid", () => {
  expectFail(verify(toComments([rc({ prev_hash: "f".repeat(64) })])), RECEIPT_REASON.invalid);
});

t("모호한 입력: 변경 파일 목록이 없으면 invalid(fail-closed)", () => {
  expectFail(verify(toComments(chainOf([rc()])), { changedFiles: undefined }), RECEIPT_REASON.invalid);
});

t("모호한 입력: 상대 경로 탈출(..)이 든 파일 경로는 invalid", () => {
  const res = verify(toComments(chainOf([rc({ grade: "low" })])), { changedFiles: ["docs/context/../../scripts/lib/review-receipt.mjs"] });
  expectFail(res, RECEIPT_REASON.invalid);
});

t("모호한 입력: 마커가 한 코멘트에 두 번 있으면 invalid", () => {
  const body = `${REMOTE_MARKER}\n${REMOTE_MARKER}\n${FENCE}json\n{}\n${FENCE}`;
  const comments = [{ id: 1, user_login: "fake-bot", created_at: at(1), updated_at: at(1), body }];
  expectFail(verify(comments), RECEIPT_REASON.invalid);
});

t("기존 checkReceipt 기본 동작 불변: 옵션 없으면 검수자 등급 판정이 그대로 실행된다", () => {
  // 가짜 모델 이름은 legacy 서열에 없으므로 기본 판정은 insufficient 여야 한다.
  const expect = { repo: REPO, pr: PR, sha: H1 };
  const receipt = rc({ grade: "gate", reviewer_model: "fake-reviewer-m1" });
  assert.equal(checkReceipt(receipt, expect, policy).reason, RECEIPT_REASON.insufficient);
  assert.equal(checkReceipt(receipt, expect, policy, null, null, {}).reason, RECEIPT_REASON.insufficient);
  // 문자열 "true" 등 엄격하지 않은 값으로는 생략이 켜지지 않는다.
  assert.equal(checkReceipt(receipt, expect, policy, null, null, { skipReviewerPolicy: "true" }).reason, RECEIPT_REASON.insufficient);
  // RPL-401 D2: 서버 옵션은 gate 관측 영수증의 모델 서열 대조를 유지한다. 가짜 모델은 서버에서도 거부한다(fail-closed).
  assert.equal(checkReceipt(receipt, expect, policy, null, null, { skipReviewerPolicy: true }).reason, RECEIPT_REASON.insufficient);
  // legacy 서열의 공개 모델(opus, effort high)이면 서버 옵션에서도 통과하고, 나머지 규칙은 그대로다.
  assert.equal(checkReceipt(rc({ grade: "gate" }), expect, policy, null, null, { skipReviewerPolicy: true }).ok, true);
  assert.equal(
    checkReceipt(rc({ findings: { blocker: 1, major: 0, minor: 0 } }), expect, policy, null, null, { skipReviewerPolicy: true }).reason,
    RECEIPT_REASON.rejected,
  );
});

t("신뢰 경계: 외부인이 쓴 gate 영수증(위조)만 있으면 거부한다(missing)", () => {
  const forged = outsiderComment(markerBody(chainOf([rc()])[0]));
  expectFail(verify([forged]), RECEIPT_REASON.missing);
});

t("신뢰 경계: 외부인이 깨뜨린 마커 코멘트는 무시하고, 신뢰 작성자의 정상 사슬은 그대로 통과한다", () => {
  const broken = outsiderComment(`${REMOTE_MARKER}\n${FENCE}json\n{깨짐\n${FENCE}`);
  const res = verify([...toComments(chainOf([rc()])), broken]);
  assert.equal(res.ok, true, res.message);
});

t("신뢰 경계: 외부인이 끼워 넣은 영수증은 사슬에 들어가지 않아 신뢰 작성자의 정상 판정을 막지 못한다", () => {
  const forgedMiddle = outsiderComment(markerBody(rc({ head_sha: H3, grade: "low" })), 901);
  const res = verify([...toComments(chainOf([rc()])), forgedMiddle]);
  assert.equal(res.ok, true, res.message);
});

t("신뢰 경계: trustedLogins 가 없으면 거부한다(trust_missing)", () => {
  const res = verify(toComments(chainOf([rc()])), { trustedLogins: undefined });
  assert.equal(res.ok, false);
  assert.equal(res.stopped_reason, REMOTE_TRUST_MISSING, res.message);
});

t("신뢰 경계: trustedLogins 가 빈 배열이면 거부한다(trust_missing)", () => {
  const res = verify(toComments(chainOf([rc()])), { trustedLogins: [] });
  assert.equal(res.ok, false);
  assert.equal(res.stopped_reason, REMOTE_TRUST_MISSING, res.message);
});

t("rename: previous_filename 의 경계 경로가 하한에 들어가 low 영수증이 거부된다", () => {
  const files = [{ filename: "docs/context/new.md", previous_filename: "scripts/lib/review-receipt.mjs" }];
  expectFail(verify(toComments(chainOf([rc({ grade: "low" })])), { changedFiles: files }), RECEIPT_REASON.insufficient);
});

t("rename: 두 경로가 모두 저위험 허용 목록 안이면 low 영수증이 통과한다", () => {
  const files = [{ filename: "docs/context/new.md", previous_filename: "docs/examples/old.md" }];
  const res = verify(toComments(chainOf([rc({ grade: "low" })])), { changedFiles: files });
  assert.equal(res.ok, true, res.message);
});

t("보조 함수: 정규 JSON은 키 순서와 무관하고 해시가 같다", () => {
  assert.equal(canonicalJson({ b: 1, a: { d: [2, 1], c: null } }), canonicalJson({ a: { c: null, d: [2, 1] }, b: 1 }));
  assert.equal(receiptChainHash({ b: 1, a: 2 }), receiptChainHash({ a: 2, b: 1 }));
});

t("보조 함수: 영수증 아닌 본문은 null, 깨진 본문은 error", () => {
  assert.equal(extractReceiptFromBody("그냥 글"), null);
  assert.ok(extractReceiptFromBody(`${REMOTE_MARKER}\n${FENCE}json\n{bad\n${FENCE}`).error);
});

// RPL-460: 서버 측도 강도 미확인(UNKNOWN) 영수증은 강도 무관 등급에서만 통과시킨다. 강도 값 자체는 서버가 판정하지 않는다(비공개 정책 없음).
const UNKNOWN_EFFORT = { reviewer_effort_requested: "high", reviewer_effort_effective: "UNKNOWN", effort_evidence: "requested_only" };
t("RPL-460 서버: 강도 미확인(UNKNOWN) gate 영수증은 증거 부족으로 거부한다", () => {
  expectFail(verify(toComments(chainOf([rc(UNKNOWN_EFFORT)]))), "review_receipt_evidence_insufficient");
});

t("RPL-460 서버: 강도 미확인 high 등급도 증거 부족으로 거부한다", () => {
  // 허용 목록 안 파일만 바뀌어 하한이 low 이므로, 하한 판정이 아니라 강도 증거 판정까지 도달한다.
  expectFail(verify(toComments(chainOf([rc({ grade: "high", ...UNKNOWN_EFFORT })])), { changedFiles: ["docs/context/a.md"] }), "review_receipt_evidence_insufficient");
});

t("RPL-460 서버: 강도 조건 없는 low 등급만 UNKNOWN 으로 통과한다", () => {
  const res = verify(toComments(chainOf([rc({ grade: "low", ...UNKNOWN_EFFORT })])), { changedFiles: ["docs/context/a.md"] });
  assert.equal(res.ok, true, res.message);
});

t("RPL-460 서버: 옛 영수증(필드 1개)은 강도 미확인으로 읽혀 gate 를 증거 부족으로 거부한다", () => {
  const old = rc();
  for (const k of EFFORT_KEYS) delete old[k];
  expectFail(verify(toComments(chainOf([old]))), "review_receipt_evidence_insufficient");
});

t("RPL-460 서버: 관측 강도 필드는 canonical JSON 해시에 들어가 바꾸면 해시가 달라진다", () => {
  const a = rc({ reviewer_effort_effective: "high" });
  const b = rc({ reviewer_effort_effective: "max" });
  assert.notEqual(receiptChainHash(a), receiptChainHash(b));
});

t("RPL-460 서버: 중간 영수증의 관측 강도를 고치면 사슬이 끊겨 invalid", () => {
  const list = chainOf([rc({ head_sha: H2, reviewer_effort_effective: "high" }), rc({ head_sha: H1 })]);
  list[0].reviewer_effort_effective = "max";  // 이미 사슬에 묶인 뒤 위조
  expectFail(verify(toComments(list)), RECEIPT_REASON.invalid);
});

t("보조 함수: 하한은 경계 경로와 허용 목록 밖 파일에 gate, 허용 목록 안에만 있으면 low", () => {
  assert.equal(requiredFloorGrade(["src/app.ts"], policy).grade, "gate");
  assert.equal(requiredFloorGrade(["docs/context/a.md"], policy).grade, "low");
  assert.equal(requiredFloorGrade(["docs/context/a.md", "scripts/lib/review-receipt.mjs"], policy).grade, "gate");
});

console.log(`test-review-receipt-remote: ok (${n} tests)`);
