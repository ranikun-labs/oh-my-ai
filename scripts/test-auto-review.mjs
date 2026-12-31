#!/usr/bin/env node
// RPL-541 S2: AUTO 독립 검수 보호 장치 테스트(오프라인).
// 가짜 transport 만 쓴다. 실제 API 호출·네트워크·API Key 를 쓰지 않는다.
// 검증 대상: 모드 선택(MANUAL 기본), 실행 전 가드(고정 HEAD·보호 경로·독립성·중복·예산), 실패 분류, 인정 조건(PoC 에서는 인정 안 함).
import assert from "node:assert/strict";
import { resolveAutoReviewMode, guardAutoReview, runAutoReview, evaluateEvidenceAcceptance, PROTECTED_AUTO_PATHS, isProtectedAutoPath } from "./lib/auto-review.mjs";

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
// RPL-541 보호 경로 정본 교체: 정책 파일(owner_confirm_paths·신뢰 루트·경계 키워드) 기반 판정으로 바뀌어야 한다.
await check("보호 경로 정본: hooks·merge-boundary·workflow·정책 파일은 보호, 일반 문서는 비보호", () => {
  for (const p of ["hooks/x.sh", "scripts/lib/merge-boundary.mjs", ".github/workflows/a.yml", "config/review-policy.json"]) {
    assert.equal(isProtectedAutoPath(p), true, `보호여야 함: ${p}`);
  }
  assert.equal(isProtectedAutoPath("docs/readme.md"), false);
});
await check("보호 경로 정본: 정책을 못 읽거나 형식이 틀리면 모든 경로를 보호로 본다(fail-closed)", () => {
  for (const pol of [null, {}, { delta: {} }, "not-object"]) {
    assert.equal(isProtectedAutoPath("docs/readme.md", pol), true, `정책 ${JSON.stringify(pol)} 에서 통과함`);
  }
});
await check("보호 경로 정본: 비정규 경로(절대·상위 이동·역슬래시·빈 값)는 보호로 본다", () => {
  for (const p of ["/etc/x", "../x", "docs\\x.md", "docs//x.md", ""]) {
    assert.equal(isProtectedAutoPath(p), true, `통과함: ${JSON.stringify(p)}`);
  }
});
await check("보호 경로 정본: 대소문자 변형(Hooks/)도 보호한다", () => {
  assert.equal(isProtectedAutoPath("Hooks/x.sh"), true);
});
// RPL-541 MINOR-1: 경계 경로(instructions·계약·스킬)와 AUTO 가드 자신(scripts/lib/auto-review*.mjs)도 보호한다.
await check("보호 경로 MINOR-1: 경계 경로(instructions·docs/contracts·skills)와 AUTO 가드 파일은 보호", () => {
  for (const p of ["instructions/harness.md", "docs/contracts/x.md", "skills/senior/SKILL.md", "skills/dev-main-flow/SKILL.md", "skills/agent-review/SKILL.md", "scripts/lib/auto-review.mjs", "scripts/lib/auto-review-request.mjs"]) {
    assert.equal(isProtectedAutoPath(p), true, `보호여야 함: ${p}`);
  }
});
await check("보호 경로 MINOR-1: 경계가 아닌 일반 문서 docs/readme.md 는 비보호", () => {
  assert.equal(isProtectedAutoPath("docs/readme.md"), false);
});
// RPL-541 MINOR-b: boundary_paths 가 배열이지만 원소가 문자열이 아니면 isBoundaryPath 가 예외를 던진다(TypeError).
// owner 판정은 false 를 돌려주므로, 이 테스트가 통과하려면 경계 판정의 catch 경로(보호로 본다)를 실제로 지나야 한다.
await check("보호 경로 MINOR-b: 경계 판정이 실제로 예외를 내는 정책(boundary_paths 원소 깨짐)이면 보호로 본다(fail-closed)", () => {
  const broken = { delta: { boundary_paths: [1], boundary_path_keywords: [], owner_confirm_paths: [] } };
  assert.equal(isProtectedAutoPath("docs/readme.md", broken), true);
});
await check("보호 경로 MINOR-a: 하한 목록은 대소문자 변형도 막는다(Scripts/lib/Auto-Review.mjs 등)", () => {
  for (const p of ["Scripts/lib/auto-review.mjs", "scripts/lib/Auto-Review.mjs", "SCRIPTS/CI/check.mjs", ".GitHub/Workflows/a.yml"]) {
    assert.equal(isProtectedAutoPath(p), true, `통과함: ${p}`);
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

// R2: 위임 경계(M-01). 빈 객체·필드 누락·잘못된 scope 는 모드 해석과 실행 모두에서 막힌다.
for (const [label, d] of [
  ["빈 객체", {}],
  ["scope 누락", { id: "1", owner: "o" }],
  ["id 누락", { scope: "PR", owner: "o" }],
  ["owner 누락", { scope: "PR", id: "1" }],
  ["잘못된 scope", { scope: "FOO", id: "1", owner: "o" }],
]) {
  await check(`위임 경계: ${label} 이면 transport 0회`, async () => {
    const calls = [];
    const r = await runAutoReview({ ...base({ delegation: d }), transport: fakeTransport(calls) });
    assert.equal(calls.length, 0);
    assert.equal(r.status, "BLOCKED");
  });
  await check(`위임 경계: ${label} 이면 모드는 MANUAL`, () => {
    assert.equal(resolveAutoReviewMode({ HARNESS_AUTO_REVIEW: "AUTO" }, d).value, "MANUAL");
  });
}

// R2: 고정 HEAD 형식(M-MINOR). 40자 소문자 hex 전체 SHA 가 아니면 막는다.
await check("고정 HEAD: 40자 미만 SHA 는 transport 0회", async () => {
  const calls = [];
  const r = await runAutoReview({ ...base({ headSha: "abc123", expectedHeadSha: "abc123" }), transport: fakeTransport(calls) });
  assert.equal(calls.length, 0);
  assert.equal(r.status, "BLOCKED");
});
await check("고정 HEAD: 대문자 hex 는 transport 0회(기존 계약: 소문자 40자)", async () => {
  const up = "A".repeat(40);
  const calls = [];
  const r = await runAutoReview({ ...base({ headSha: up, expectedHeadSha: up, dedupeKey: `PR:123:${up}` }), transport: fakeTransport(calls) });
  assert.equal(calls.length, 0);
  assert.equal(r.status, "BLOCKED");
});

// R2: 중복 실행 경계(M-02). 키 상태를 알 수 없으면 차단하고, 같은 키 동시 호출은 transport 를 한 번만 부른다.
await check("중복: inFlightKeys 가 없으면(상태 확인 불가) transport 0회", async () => {
  const calls = [];
  const r = await runAutoReview({ ...base({ inFlightKeys: undefined }), transport: fakeTransport(calls) });
  assert.equal(calls.length, 0);
  assert.equal(r.status, "BLOCKED");
});
await check("중복: dedupeKey 가 없으면 transport 0회", async () => {
  const calls = [];
  const r = await runAutoReview({ ...base({ dedupeKey: undefined }), transport: fakeTransport(calls) });
  assert.equal(calls.length, 0);
  assert.equal(r.status, "BLOCKED");
});
await check("중복: 같은 키 동시 호출이면 transport 는 1회만 호출된다", async () => {
  const calls = [];
  let release;
  const gate = new Promise((res) => (release = res));
  const slow = async (req) => {
    calls.push(req);
    await gate;
    return { model: "requested-model-x", observedModel: null, text: "" };
  };
  const key = `PR:concurrent:${HEAD}`;
  const p1 = runAutoReview({ ...base({ dedupeKey: key }), transport: slow });
  const p2 = runAutoReview({ ...base({ dedupeKey: key }), transport: slow });
  const r2 = await p2;
  release();
  const r1 = await p1;
  assert.equal(calls.length, 1, `transport 호출 ${calls.length}회`);
  assert.equal(r1.status, "COMPLETED");
  assert.equal(r2.status, "BLOCKED");
});
await check("중복: 진행이 끝난 뒤 같은 키는 다시 실행할 수 있다(진행 중 키만 막음)", async () => {
  const key = `PR:sequential:${HEAD}`;
  const calls = [];
  await runAutoReview({ ...base({ dedupeKey: key }), transport: fakeTransport(calls) });
  await runAutoReview({ ...base({ dedupeKey: key }), transport: fakeTransport(calls) });
  assert.equal(calls.length, 2);
});
await check("중복: 실패로 끝난 호출도 진행 키를 해제한다", async () => {
  const key = `PR:failrelease:${HEAD}`;
  const calls = [];
  await runAutoReview({ ...base({ dedupeKey: key }), transport: fakeTransport(calls, { throws: new Error("x") }) });
  const r = await runAutoReview({ ...base({ dedupeKey: key }), transport: fakeTransport(calls) });
  assert.equal(calls.length, 2);
  assert.equal(r.status, "COMPLETED");
});

// R2: UNKNOWN 은 관측 증거가 아니다.
await check("인정: 관측 모델 값이 UNKNOWN 이면 관측 증거로 보지 않는다", () => {
  const r = evaluateEvidenceAcceptance({ observedModel: "UNKNOWN", observedReasoning: "UNKNOWN", headSha: HEAD, writerId: "w", reviewerId: "r", budgetEvidence: true, dedupeEvidence: true }, { riskGradeApproved: true });
  assert.equal(r.accepted, false);
  assert.ok(r.missing.includes("runtime_observed_model"));
  assert.ok(r.missing.includes("runtime_observed_reasoning"));
});

// RPL-541 Owner 2026-12-31: 라벨 경로의 참고 검수 허용 목록은 없앴다. 보호 판정 자체(isProtectedAutoPath)는 그대로 둔다.
await check("보호 판정 불변: 디자인 시험 파일도 정책 미지정 기본 판정은 보호(true)이고, 일반 문서는 비보호다", () => {
  assert.equal(isProtectedAutoPath("scripts/test-design-agent-plan.mjs"), true);
  assert.equal(isProtectedAutoPath("docs/readme.md"), false);
});
await check("보호 판정 불변: 워크플로·계약 경계·AUTO 가드 파일은 계속 보호(true)다", () => {
  for (const p of [".github/workflows/auto-review-advisory.yml", "scripts/lib/auto-review-ci.mjs", "docs/contracts/auto-review.md", "scripts/lib/merge-boundary.mjs"]) {
    assert.equal(isProtectedAutoPath(p), true, `보호가 빠짐: ${p}`);
  }
});

if (failures > 0) {
  console.log(`FAILED: ${failures}`);
  process.exit(1);
}
console.log("OK");
