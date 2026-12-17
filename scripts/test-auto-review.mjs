#!/usr/bin/env node
// RPL-541 S2: AUTO 독립 검수 보호 장치 테스트(오프라인).
// 가짜 transport 만 쓴다. 실제 API 호출·네트워크·API Key 를 쓰지 않는다.
// 검증 대상: 모드 선택(MANUAL 기본), 실행 전 가드(고정 HEAD·보호 경로·독립성·중복·예산), 실패 분류, 인정 조건(PoC 에서는 인정 안 함).
import assert from "node:assert/strict";
import { resolveAutoReviewMode, guardAutoReview, runAutoReview, evaluateEvidenceAcceptance, PROTECTED_AUTO_PATHS } from "./lib/auto-review.mjs";

const HEAD = "a".repeat(40);
const SCOPE = { scope: "PR", id: "123", owner: "owner-login" };

function base(over = {}) {
  return {
    mode: "AUTO",
    delegation: SCOPE,
    headSha: HEAD,
    expectedHeadSha: HEAD,
    changedPaths: ["docs/context/note.md"],
    writerId: "writer-1",
    reviewerId: "reviewer-1",
    inFlightKeys: [],
    dedupeKey: `PR:123:${HEAD}`,
    budget: { used: 0, limit: 5 },
    ...over,
  };
}

function fakeTransport(calls, { throws = null } = {}) {
  return async (req) => {
    calls.push(req);
    if (throws) throw throws;
    return { model: "requested-model-x", observedModel: null, text: "no findings" };
  };
}

let failures = 0;
async function check(name, fn) {
  try {
    await fn();
    console.log(`PASS ${name}`);
  } catch (e) {
    failures += 1;
    console.log(`FAIL ${name}: ${e.message.split("\n")[0]}`);
  }
}

await check("모드: 환경 변수가 없으면 MANUAL(기본)", () => {
  assert.equal(resolveAutoReviewMode({}, SCOPE).value, "MANUAL");
});
await check("모드: 위임 범위 없이 AUTO 를 켜도 MANUAL", () => {
  assert.equal(resolveAutoReviewMode({ HARNESS_AUTO_REVIEW: "AUTO" }, null).value, "MANUAL");
});
await check("모드: 알 수 없는 값은 MANUAL(fail-safe)", () => {
  assert.equal(resolveAutoReviewMode({ HARNESS_AUTO_REVIEW: "yes" }, SCOPE).value, "MANUAL");
});
await check("모드: 명시 AUTO + 위임 범위가 있으면 AUTO", () => {
  assert.equal(resolveAutoReviewMode({ HARNESS_AUTO_REVIEW: "AUTO" }, SCOPE).value, "AUTO");
});

await check("가드: MANUAL 이면 실행하지 않는다", () => {
  assert.equal(guardAutoReview(base({ mode: "MANUAL" })).run, false);
});
await check("가드: 위임 범위가 없으면 실행하지 않는다", () => {
  assert.equal(guardAutoReview(base({ delegation: null })).run, false);
});
await check("가드: 고정 HEAD 와 다르면 실행하지 않는다", () => {
  assert.equal(guardAutoReview(base({ headSha: "b".repeat(40) })).run, false);
});
await check("가드: 보호 경로가 포함되면 실행하지 않는다(4개 전부)", () => {
  for (const p of ["scripts/ci/check.mjs", ".github/workflows/ci.yml", "config/review-policy.json", "scripts/test-git-rules-contract.mjs"]) {
    const d = guardAutoReview(base({ changedPaths: [p] }));
    assert.equal(d.run, false, `보호 경로 ${p} 가 통과함`);
  }
});
await check("가드: 보호 경로 목록은 정책 파일 4개를 모두 포함한다", () => {
  for (const p of ["scripts/ci/", ".github/workflows/", "config/review-policy.json", "scripts/test-git-rules-contract.mjs"]) {
    assert.ok(PROTECTED_AUTO_PATHS.some((x) => x === p || x === p.replace(/\/$/, "") || p.startsWith(x)), `목록에 없음: ${p}`);
  }
});
await check("가드: 변경 파일이 비어 있으면 실행하지 않는다(판정 불가)", () => {
  assert.equal(guardAutoReview(base({ changedPaths: [] })).run, false);
});
await check("가드: Writer 와 Reviewer 가 같으면 실행하지 않는다(독립성)", () => {
  assert.equal(guardAutoReview(base({ reviewerId: "writer-1" })).run, false);
});
await check("가드: 같은 키가 진행 중이면 실행하지 않는다(중복 방지)", () => {
  assert.equal(guardAutoReview(base({ inFlightKeys: [`PR:123:${HEAD}`] })).run, false);
});
await check("가드: 예산을 다 쓰면 실행하지 않는다", () => {
  assert.equal(guardAutoReview(base({ budget: { used: 5, limit: 5 } })).run, false);
});
await check("가드: 정상 조건이면 실행한다", () => {
  assert.equal(guardAutoReview(base()).run, true);
});

await check("실행: 가드 차단이면 transport 를 호출하지 않는다", async () => {
  const calls = [];
  const r = await runAutoReview({ ...base({ mode: "MANUAL" }), transport: fakeTransport(calls) });
  assert.equal(calls.length, 0);
  assert.equal(r.status, "BLOCKED");
  assert.equal(r.advisory, true);
});
await check("실행: 정상이면 transport 를 1회만 호출하고 advisory 로 표시한다", async () => {
  const calls = [];
  const r = await runAutoReview({ ...base(), transport: fakeTransport(calls) });
  assert.equal(calls.length, 1);
  assert.equal(r.status, "COMPLETED");
  assert.equal(r.advisory, true);
  assert.equal(r.headSha, HEAD);
});
await check("실행: transport 실패는 PASS 가 아니고 API 실패로 분류한다", async () => {
  const calls = [];
  const r = await runAutoReview({ ...base(), transport: fakeTransport(calls, { throws: new Error("503") }) });
  assert.equal(calls.length, 1);
  assert.notEqual(r.status, "PASS");
  assert.equal(r.status, "ERROR");
  assert.equal(r.failureKind, "API_OR_USAGE");
});
await check("실행: 요청 모델 필드를 관측 모델로 기록하지 않는다(observed 는 null 유지)", async () => {
  const calls = [];
  const r = await runAutoReview({ ...base(), transport: fakeTransport(calls) });
  assert.equal(r.evidence.observedModel, null);
  assert.equal(r.evidence.requestedModel, "requested-model-x");
});

await check("인정: PoC 에서는 모든 증거가 있어도 독립 검수 증거로 인정하지 않는다", () => {
  const full = {
    observedModel: "observed-model-x",
    observedReasoning: "high",
    headSha: HEAD,
    writerId: "writer-1",
    reviewerId: "reviewer-1",
    budgetEvidence: true,
    dedupeEvidence: true,
  };
  const r = evaluateEvidenceAcceptance(full, { riskGradeApproved: false });
  assert.equal(r.accepted, false);
  assert.ok(r.missing.includes("approved_risk_grade"));
});
await check("인정: 관측 모델이 null 이면 UNKNOWN 으로 보고 인정하지 않는다", () => {
  const r = evaluateEvidenceAcceptance({ observedModel: null, observedReasoning: null, headSha: HEAD, writerId: "w", reviewerId: "r", budgetEvidence: true, dedupeEvidence: true }, { riskGradeApproved: true });
  assert.equal(r.accepted, false);
  assert.ok(r.missing.includes("runtime_observed_model"));
  assert.ok(r.missing.includes("runtime_observed_reasoning"));
});
await check("인정: 승인된 위험 등급에서 모든 증거가 있으면 인정 조건을 충족한다", () => {
  const r = evaluateEvidenceAcceptance({ observedModel: "m", observedReasoning: "high", headSha: HEAD, writerId: "w", reviewerId: "r", budgetEvidence: true, dedupeEvidence: true }, { riskGradeApproved: true });
  assert.equal(r.accepted, true);
  assert.deepEqual(r.missing, []);
});

if (failures > 0) {
  console.log(`FAILED: ${failures}`);
  process.exit(1);
}
console.log("OK");
