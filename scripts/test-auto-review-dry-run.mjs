#!/usr/bin/env node
// RPL-541: AUTO 독립 검수 dry-run 테스트(오프라인).
// 네트워크·API Key·실제 모델 호출 0. 가짜 transport 만 쓰며 transport 호출 횟수를 직접 단언한다.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { runDryRun } from "./auto-review-dry-run.mjs";

const CLI = fileURLToPath(new URL("./auto-review-dry-run.mjs", import.meta.url));
const HEAD = "a".repeat(40);
const SENTINEL = "sk-dryrun-sentinel-DO-NOT-PRINT";
const OK_DELEGATION = { scope: "PR", id: "541", owner: "owner-login" };
const AUTO_ENV = { HARNESS_AUTO_REVIEW: "AUTO" };

function base(over = {}) {
  return {
    pr: 541,
    delegation: OK_DELEGATION,
    headSha: HEAD,
    expectedHeadSha: HEAD,
    // 일반 문서 경로(비경계). docs/contracts 는 MINOR-1 이후 경계 경로라 보호로 판정되므로 고정 입력으로 쓰지 않는다.
    changedPaths: ["docs/readme.md"],
    writerId: "writer-1",
    reviewerId: "reviewer-1",
    budget: { used: 0, limit: 5 },
    riskGrade: "standard",
    ...over,
  };
}

const stage = (r, name) => r.stages.find((s) => s.stage === name);

let failures = 0;
async function check(name, fn) {
  try {
    await fn();
    console.log(`PASS ${name}`);
  } catch (e) {
    failures += 1;
    console.log(`FAIL ${name}: ${String(e?.message ?? e).split("\n")[0]}`);
  }
}

// 공통 불변식: 모든 출력은 dry-run 이고 API 를 호출하지 않으며 영수증을 기록하지 않는다.
function assertInvariants(r) {
  assert.equal(r.dry_run, true);
  assert.equal(r.api_called, false);
  assert.equal(r.receipt_recorded, false);
  assert.equal(r.advisory, true);
  assert.equal(r.evidence_acceptance.accepted, false, "PoC 결과는 인정되지 않아야 한다");
  assert.ok(r.evidence_acceptance.missing.includes("approved_risk_grade"));
}

await check("MANUAL 기본값(환경 변수 없음)이면 실행하지 않는다", async () => {
  const r = await runDryRun(base(), {});
  assertInvariants(r);
  assert.equal(stage(r, "mode").pass, false);
  assert.equal(r.run_status, "BLOCKED");
  assert.equal(r.transport_calls, 0);
});

await check("MANUAL 명시(HARNESS_AUTO_REVIEW=MANUAL)이면 실행하지 않는다", async () => {
  const r = await runDryRun(base(), { HARNESS_AUTO_REVIEW: "MANUAL" });
  assertInvariants(r);
  assert.equal(r.transport_calls, 0);
});

await check("AUTO 위임 범위 밖(scope 가 PR·TASK·F4 아님)이면 MANUAL 로 거부, transport 0회", async () => {
  const r = await runDryRun(base({ delegation: { scope: "REPO", id: "x", owner: "o" } }), AUTO_ENV);
  assertInvariants(r);
  assert.equal(stage(r, "mode").pass, false);
  assert.equal(stage(r, "delegation").pass, false);
  assert.equal(r.transport_calls, 0);
});

await check("AUTO 위임 필드 누락(id 없음)이면 거부, transport 0회", async () => {
  const r = await runDryRun(base({ delegation: { scope: "PR", owner: "o" } }), AUTO_ENV);
  assertInvariants(r);
  assert.equal(r.transport_calls, 0);
  assert.equal(stage(r, "delegation").pass, false);
});

await check("AUTO 위임 없음(delegation 생략)이면 거부, transport 0회", async () => {
  const input = base();
  delete input.delegation;
  const r = await runDryRun(input, AUTO_ENV);
  assertInvariants(r);
  assert.equal(r.transport_calls, 0);
});

await check("보호 경로(.github/workflows) 포함 PR이면 AUTO 인정 불가, transport 0회", async () => {
  const r = await runDryRun(base({ changedPaths: ["docs/x.md", ".github/workflows/review.yml"] }), AUTO_ENV);
  assertInvariants(r);
  assert.equal(stage(r, "protected_paths").pass, false);
  assert.deepEqual(stage(r, "protected_paths").detail, [".github/workflows/review.yml"]);
  assert.equal(r.run_status, "BLOCKED");
  assert.equal(r.transport_calls, 0);
});

await check("보호 경로(scripts/ci/ 하위, config/review-policy.json)도 차단된다", async () => {
  const r1 = await runDryRun(base({ changedPaths: ["scripts/ci/check-x.mjs"] }), AUTO_ENV);
  const r2 = await runDryRun(base({ changedPaths: ["config/review-policy.json"] }), AUTO_ENV);
  assert.equal(r1.transport_calls, 0);
  assert.equal(r2.transport_calls, 0);
  assert.equal(stage(r1, "protected_paths").pass, false);
  assert.equal(stage(r2, "protected_paths").pass, false);
});

await check("정상 AUTO 위임이면 단계 통과, 가짜 transport 1회, api_called false", async () => {
  const r = await runDryRun(base(), AUTO_ENV);
  assertInvariants(r);
  assert.equal(stage(r, "mode").pass, true);
  assert.equal(stage(r, "delegation").pass, true);
  assert.equal(stage(r, "pre_run_guard").pass, true);
  assert.equal(stage(r, "protected_paths").pass, true);
  assert.equal(stage(r, "cost_cap").pass, true);
  assert.equal(r.run_status, "COMPLETED");
  assert.equal(r.transport_calls, 1);
  assert.equal(r.transport, "dry-run-fake");
});

await check("정상 AUTO여도 증거 인정 단계는 실패(approved_risk_grade·영속 증거 누락)", async () => {
  const r = await runDryRun(base(), AUTO_ENV);
  assert.equal(stage(r, "evidence_acceptance").pass, false);
  for (const m of ["approved_risk_grade", "budget_evidence", "dedupe_evidence"]) {
    assert.ok(r.evidence_acceptance.missing.includes(m), `missing 에 ${m} 없음`);
  }
});

await check("고정 HEAD 불일치면 가드 차단, transport 0회", async () => {
  const r = await runDryRun(base({ expectedHeadSha: "b".repeat(40) }), AUTO_ENV);
  assert.equal(r.transport_calls, 0);
  assert.equal(stage(r, "pre_run_guard").pass, false);
});

await check("Writer 와 Reviewer 가 같으면 차단(독립성), transport 0회", async () => {
  const r = await runDryRun(base({ reviewerId: "writer-1" }), AUTO_ENV);
  assert.equal(r.transport_calls, 0);
  assert.equal(stage(r, "pre_run_guard").pass, false);
});

await check("예산 상한 도달이면 비용 상한 단계 실패, transport 0회", async () => {
  const r = await runDryRun(base({ budget: { used: 5, limit: 5 } }), AUTO_ENV);
  assert.equal(stage(r, "cost_cap").pass, false);
  assert.equal(r.transport_calls, 0);
});

await check("실제 호출 경로 transport(messages-api)는 거부한다", async () => {
  await assert.rejects(runDryRun(base({ transport: "messages-api" }), AUTO_ENV), /실제 호출 경로 거부/);
});

await check("입력에 API Key 로 보이는 필드가 있으면 거부한다(값을 읽거나 출력하지 않음)", async () => {
  await assert.rejects(runDryRun(base({ apiKey: SENTINEL }), AUTO_ENV), /비밀값/);
});

// RPL-541 MINOR-1: 비밀값 필드 검사는 중첩 객체·배열까지 재귀로 한다. 거부 메시지에 값은 없어야 한다.
const rejectsSecretWithoutValue = (e) => /비밀값/.test(e.message) && !e.message.includes(SENTINEL);
await check("MINOR-1: 중첩 객체 안의 API Key 필드도 거부하고 값을 출력하지 않는다", async () => {
  await assert.rejects(runDryRun(base({ delegation: { ...OK_DELEGATION, meta: { apiKey: SENTINEL } } }), AUTO_ENV), rejectsSecretWithoutValue);
});
await check("MINOR-1: 배열 안 객체의 password 필드도 거부한다", async () => {
  await assert.rejects(runDryRun(base({ notes: [{ items: [{ password: SENTINEL }] }] }), AUTO_ENV), rejectsSecretWithoutValue);
});

await check("환경 변수에 API Key가 있어도 읽지 않는다(접근 키 추적)", async () => {
  const accessed = [];
  const env = new Proxy(
    { ...AUTO_ENV, ANTHROPIC_API_KEY: SENTINEL },
    {
      get(target, key) {
        accessed.push(String(key));
        return target[key];
      },
    },
  );
  const r = await runDryRun(base(), env);
  assert.equal(r.transport_calls, 1);
  assert.ok(!accessed.includes("ANTHROPIC_API_KEY"), `접근한 키: ${accessed.join(",")}`);
  assert.ok(!JSON.stringify(r).includes(SENTINEL), "출력에 키 값이 있다");
});

await check("CLI 실행: API Key 환경 변수가 있어도 출력에 값이 없고 api_called false, 실제 API 호출 0(가짜 transport 1회)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "auto-review-dry-run-"));
  try {
    const input = join(dir, "input.json");
    writeFileSync(input, JSON.stringify(base()));
    const out = execFileSync(process.execPath, [CLI, "--input", input], {
      env: { PATH: process.env.PATH, HARNESS_AUTO_REVIEW: "AUTO", ANTHROPIC_API_KEY: SENTINEL },
      encoding: "utf8",
    });
    assert.ok(!out.includes(SENTINEL), "CLI 출력에 키 값이 있다");
    const r = JSON.parse(out);
    assertInvariants(r);
    assert.equal(r.transport_calls, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// RPL-541 MINOR-2: JSON 파싱 실패 시 오류 원문(입력 일부가 섞일 수 있음) 대신 고정 문구만 출력한다.
await check("MINOR-2: JSON 파싱 실패 시 고정 문구만 출력하고 입력 내용을 출력하지 않는다", () => {
  const dir = mkdtempSync(join(tmpdir(), "auto-review-dry-run-"));
  try {
    const bad = join(dir, "bad.json");
    writeFileSync(bad, `{"note": "${SENTINEL}", broken`);
    const res = spawnSync(process.execPath, [CLI, "--input", bad], { encoding: "utf8", env: { PATH: process.env.PATH } });
    assert.equal(res.status, 2);
    assert.match(res.stderr, /입력 JSON 파싱 실패/);
    assert.ok(!res.stderr.includes(SENTINEL), "파싱 실패 출력에 입력 내용이 있다");
    assert.ok(!res.stderr.includes("broken"), "파싱 실패 출력에 입력 원문 조각이 있다");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await check("CLI: 실제 API 호출 옵션(--call-api)은 거부하고 종료 코드 2", async () => {
  const res = spawnSync(process.execPath, [CLI, "--call-api"], { encoding: "utf8", env: { PATH: process.env.PATH } });
  assert.equal(res.status, 2);
  assert.match(res.stderr, /거부/);
});

if (failures > 0) {
  console.log(`FAILED: ${failures}`);
  process.exit(1);
}
console.log("OK");
