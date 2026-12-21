#!/usr/bin/env node
// RPL-541 A안: AUTO 검수 결과의 advisory 기록 테스트(오프라인).
// 네트워크·gh·git 쓰기·API Key 를 쓰지 않는다. 기록 위치는 임시 XDG_STATE_HOME 으로 격리한다.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { buildAdvisoryRecord, findSecretKeyPath } from "./lib/auto-review-advisory.mjs";

const CLI = fileURLToPath(new URL("./auto-review-ingest.mjs", import.meta.url));
const HEAD = "b".repeat(40);
const SENTINEL = "SENTINEL-ADVISORY-DO-NOT-ECHO";
const DELEG = { scope: "PR", id: "586", owner: "owner-login" };

// 모든 조건을 충족한 기본 입력. 런타임 관측 값은 parsed 에서만 온다(effortObserved·model).
function input(over = {}) {
  return {
    repo: "ranikun-labs/oh-my-ai",
    pr: 600,
    headSha: HEAD,
    runId: "run-1",
    runUrl: "https://github.com/ranikun-labs/oh-my-ai/actions/runs/1",
    grade: "low",
    changedPaths: ["docs/readme.md"],
    parsed: {
      status: "OK",
      verdict: "MERGE_READY",
      counts: { blocker: 0, major: 0, minor: 0 },
      reviewedFiles: ["docs/readme.md"],
      model: "resp-model-fake",
      effortObserved: "high",
    },
    evidence: { headSha: HEAD, writerId: "writer-1", reviewerId: "reviewer-1", budgetEvidence: true, dedupeEvidence: true },
    delegation: DELEG,
    ...over,
  };
}
const withParsed = (p) => input({ parsed: { ...input().parsed, ...p } });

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

// ---- 순수 함수: buildAdvisoryRecord ----

await check("UNKNOWN 강도(관측 값 UNKNOWN)면 MANUAL_REQUIRED", () => {
  const r = buildAdvisoryRecord(withParsed({ effortObserved: "UNKNOWN" }));
  assert.equal(r.disposition, "MANUAL_REQUIRED");
  assert.ok(r.missing.includes("runtime_observed_reasoning"));
});

await check("강도 관측 없음(null, 현재 파서 기본값)이면 MANUAL_REQUIRED", () => {
  const r = buildAdvisoryRecord(withParsed({ effortObserved: null }));
  assert.equal(r.disposition, "MANUAL_REQUIRED");
  assert.ok(r.missing.includes("runtime_observed_reasoning"));
});

await check("high 등급이면 증거가 충분해도 MANUAL_REQUIRED(인정 범위 제외)", () => {
  const r = buildAdvisoryRecord(input({ grade: "high" }));
  assert.equal(r.disposition, "MANUAL_REQUIRED");
  assert.ok(r.reasons.some((x) => /high/.test(x)));
});

await check("gate 등급이면 MANUAL_REQUIRED", () => {
  assert.equal(buildAdvisoryRecord(input({ grade: "gate" })).disposition, "MANUAL_REQUIRED");
});

await check("보호 경로(hooks/x.sh)가 하나라도 있으면 MANUAL_REQUIRED", () => {
  const r = buildAdvisoryRecord(input({ changedPaths: ["docs/readme.md", "hooks/x.sh"], parsed: { ...input().parsed, reviewedFiles: ["docs/readme.md", "hooks/x.sh"] } }));
  assert.equal(r.disposition, "MANUAL_REQUIRED");
  assert.ok(r.reasons.some((x) => /보호/.test(x)));
});

await check("Writer 와 Reviewer 가 같으면 MANUAL_REQUIRED(독립성)", () => {
  const r = buildAdvisoryRecord(input({ evidence: { headSha: HEAD, writerId: "same", reviewerId: "same", budgetEvidence: true, dedupeEvidence: true } }));
  assert.equal(r.disposition, "MANUAL_REQUIRED");
  assert.ok(r.missing.includes("independent_reviewer"));
});

await check("고정 HEAD 가 검수 증거와 다르면 MANUAL_REQUIRED", () => {
  const r = buildAdvisoryRecord(input({ evidence: { headSha: "c".repeat(40), writerId: "w", reviewerId: "r", budgetEvidence: true, dedupeEvidence: true } }));
  assert.equal(r.disposition, "MANUAL_REQUIRED");
  assert.ok(r.reasons.some((x) => /HEAD/.test(x)));
});

await check("위임 범위가 없으면 MANUAL_REQUIRED", () => {
  assert.equal(buildAdvisoryRecord(input({ delegation: null })).disposition, "MANUAL_REQUIRED");
});

await check("예산 증거가 없으면 MANUAL_REQUIRED", () => {
  const r = buildAdvisoryRecord(input({ evidence: { headSha: HEAD, writerId: "w", reviewerId: "r", budgetEvidence: false, dedupeEvidence: true } }));
  assert.equal(r.disposition, "MANUAL_REQUIRED");
  assert.ok(r.missing.includes("budget_evidence"));
});

await check("중복 방지 증거가 없으면 MANUAL_REQUIRED", () => {
  const r = buildAdvisoryRecord(input({ evidence: { headSha: HEAD, writerId: "w", reviewerId: "r", budgetEvidence: true, dedupeEvidence: false } }));
  assert.equal(r.disposition, "MANUAL_REQUIRED");
  assert.ok(r.missing.includes("dedupe_evidence"));
});

await check("검수 판정이 MERGE_READY 가 아니면 MANUAL_REQUIRED", () => {
  assert.equal(buildAdvisoryRecord(withParsed({ verdict: "CHANGES_REQUIRED", counts: { blocker: 0, major: 1, minor: 0 } })).disposition, "MANUAL_REQUIRED");
});

await check("응답 파싱이 ERROR 면 MANUAL_REQUIRED", () => {
  assert.equal(buildAdvisoryRecord(input({ parsed: { status: "ERROR", reason: "판정 JSON 파싱 실패" } })).disposition, "MANUAL_REQUIRED");
});

await check("low 등급에서 모든 증거가 충족돼도 ADVISORY_ONLY 이고 mergeEligible 은 false 다", () => {
  const r = buildAdvisoryRecord(input());
  assert.equal(r.disposition, "ADVISORY_ONLY");
  assert.equal(r.mergeEligible, false);
  assert.equal(r.advisory, true);
  assert.equal(r.kind, "auto-review-advisory");
  assert.equal(r.status, "ADVISORY_NOT_ACCEPTED");
});

await check("standard 등급도 증거가 충족되면 ADVISORY_ONLY, mergeEligible 은 여전히 false", () => {
  const r = buildAdvisoryRecord(input({ grade: "standard" }));
  assert.equal(r.disposition, "ADVISORY_ONLY");
  assert.equal(r.mergeEligible, false);
});

await check("dedupeKey 는 repo#pr@sha:runId 형식이다", () => {
  assert.equal(buildAdvisoryRecord(input()).dedupeKey, `ranikun-labs/oh-my-ai#600@${HEAD}:run-1`);
});

await check("입력이 불완전하면(runId 없음) dedupeKey 가 null 이고 MANUAL_REQUIRED 다", () => {
  const r = buildAdvisoryRecord(input({ runId: "" }));
  assert.equal(r.dedupeKey, null);
  assert.equal(r.disposition, "MANUAL_REQUIRED");
});

await check("기록 필드에 API Key 나 토큰 값이 들어가지 않는다(요청 모델을 관측 모델로 복사하지 않음)", () => {
  const r = buildAdvisoryRecord(input({ parsed: { ...input().parsed, model: undefined, effortObserved: "high" } }));
  assert.equal(r.observedModel, null);
  assert.equal(r.disposition, "MANUAL_REQUIRED");
});

await check("findSecretKeyPath 는 중첩 객체·배열 안의 비밀값 필드 경로를 값 없이 돌려준다", () => {
  assert.equal(findSecretKeyPath({ a: { b: [{ apiKey: SENTINEL }] } }), "$.a.b[0].apiKey");
  assert.equal(findSecretKeyPath(input()), null);
});

// ---- CLI: 임시 XDG_STATE_HOME 으로 격리 ----

function withTmp(fn) {
  const dir = mkdtempSync(join(tmpdir(), "auto-review-advisory-"));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
function runCli(file, xdg) {
  return spawnSync(process.execPath, [CLI, "--input", file], { encoding: "utf8", env: { PATH: process.env.PATH, XDG_STATE_HOME: xdg } });
}

await check("CLI: 같은 dedupeKey 를 두 번 넣으면 두 번째는 기록하지 않는다(중복, exit 0)", () => {
  withTmp((dir) => {
    const f = join(dir, "in.json");
    writeFileSync(f, JSON.stringify(input()));
    const xdg = join(dir, "state");
    const a = runCli(f, xdg);
    assert.equal(a.status, 0, a.stderr);
    const b = runCli(f, xdg);
    assert.equal(b.status, 0, b.stderr);
    assert.equal(JSON.parse(b.stdout).dedupe, "duplicate");
    const out = JSON.parse(a.stdout);
    const lines = readFileSync(out.path, "utf8").trim().split("\n");
    assert.equal(lines.length, 1, `줄 수 ${lines.length}`);
  });
});

await check("CLI: 다른 runId 는 새 줄로 기록한다", () => {
  withTmp((dir) => {
    const xdg = join(dir, "state");
    const f1 = join(dir, "a.json");
    const f2 = join(dir, "b.json");
    writeFileSync(f1, JSON.stringify(input()));
    writeFileSync(f2, JSON.stringify(input({ runId: "run-2" })));
    const a = runCli(f1, xdg);
    const b = runCli(f2, xdg);
    assert.equal(JSON.parse(b.stdout).dedupe, "new");
    const lines = readFileSync(JSON.parse(a.stdout).path, "utf8").trim().split("\n");
    assert.equal(lines.length, 2);
  });
});

await check("CLI: 비밀값 필드가 있는 입력은 거부(exit 2)하고 값을 출력하지 않는다", () => {
  withTmp((dir) => {
    const f = join(dir, "secret.json");
    writeFileSync(f, JSON.stringify(input({ evidence: { ...input().evidence, meta: { apiKey: SENTINEL } } })));
    const xdg = join(dir, "state");
    const r = runCli(f, xdg);
    assert.equal(r.status, 2);
    assert.ok(!r.stderr.includes(SENTINEL) && !r.stdout.includes(SENTINEL));
    assert.equal(existsSync(join(xdg, "oh-my-ai", "auto-review-advisory")), false, "거부했는데 기록 디렉터리가 생겼다");
  });
});

await check("CLI: 기록은 사용자 로컬 상태 경로에만 쓰고 review-receipts 경로는 만들지 않는다", () => {
  withTmp((dir) => {
    const f = join(dir, "in.json");
    writeFileSync(f, JSON.stringify(input()));
    const xdg = join(dir, "state");
    const r = runCli(f, xdg);
    assert.equal(r.status, 0, r.stderr);
    const out = JSON.parse(r.stdout);
    assert.ok(out.path.startsWith(join(xdg, "oh-my-ai", "auto-review-advisory")), out.path);
    assert.ok(out.path.endsWith(join("ranikun-labs", "oh-my-ai", "pr-600.jsonl")), out.path);
    assert.equal(existsSync(join(xdg, "oh-my-ai", "review-receipts")), false);
    assert.equal(out.mergeEligible, false);
  });
});

await check("CLI: 기록 줄에는 disposition 과 mergeEligible false 가 있다", () => {
  withTmp((dir) => {
    const f = join(dir, "in.json");
    writeFileSync(f, JSON.stringify(input({ grade: "high" })));
    const xdg = join(dir, "state");
    const r = runCli(f, xdg);
    const rec = JSON.parse(readFileSync(JSON.parse(r.stdout).path, "utf8").trim());
    assert.equal(rec.disposition, "MANUAL_REQUIRED");
    assert.equal(rec.mergeEligible, false);
  });
});

if (failures > 0) {
  console.log(`FAILED: ${failures}`);
  process.exit(1);
}
console.log("OK");
