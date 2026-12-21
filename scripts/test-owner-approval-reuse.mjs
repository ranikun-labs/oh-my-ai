#!/usr/bin/env node
// RPL-555: 기존 Owner 승인 재사용(findPriorOwnerApproval, §6.2.2 ⓪) 회귀 테스트.
// 같은 질문·같은 저장소의 기존 답이 있을 때만 재질문을 불필요로 보고, Gate·애매함·기록 없음·읽기 실패는 모두 묻는다.
// 모든 상태는 임시 디렉터리(OH_MY_AI_STATE_ROOT, HOME)에만 쓴다. 실제 state를 건드리지 않는다.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "approval-reuse-"));
process.on("exit", () => fs.rmSync(tmp, { recursive: true, force: true }));
const stateRoot = path.join(tmp, "state");
const homeDir = path.join(tmp, "home");
fs.mkdirSync(stateRoot, { mode: 0o700 });
fs.chmodSync(stateRoot, 0o700);
fs.mkdirSync(homeDir, { mode: 0o700 });
process.env.OH_MY_AI_STATE_ROOT = stateRoot;
process.env.HOME = homeDir;
process.env.CLAUDE_CODE_SESSION_ID = "";

let failed = 0;
const ok = (name, fn) => {
  try { fn(); console.log(`PASS ${name}`); } catch (e) { failed += 1; console.log(`FAIL ${name}\n  ${e.message}`); }
};

const handoff = await import("./lib/owner-handoff-decision.mjs");
const queue = await import("./lib/owner-decision-queue.mjs");

const QUESTION = "PR #12의 보호 경로 병합을 진행할까요?";
const ROUTINE_ASK = { question: QUESTION, kind: "routine", inApprovedScope: true, repo: "oh-my-ai" };
const approved = (over = {}) => [{
  header: "병합",
  question_hash: queue.ownerQuestionHash(QUESTION),
  answer_label: "진행",
  repo: "oh-my-ai",
  recorded_at: "2026-12-21T01:00:00.000Z",
  ...over,
}];

ok("RA-001 같은 질문·같은 저장소의 기존 승인 → 재질문 불필요 + 근거(ID·시각)", () => {
  const r = handoff.findPriorOwnerApproval(ROUTINE_ASK, approved());
  assert.equal(r.decision, "reuse_unnecessary", r.reason);
  assert.equal(r.evidence.recorded_at, "2026-12-21T01:00:00.000Z");
  assert.equal(r.evidence.answer_label, "진행");
  assert.equal(r.evidence.approval_id.length, 12);
  assert.equal(r.evidence.approval_id, queue.ownerQuestionHash(QUESTION).slice(0, 12));
});

ok("RA-002 질문 공백 차이만 있으면 같은 질문으로 본다(정규화)", () => {
  const r = handoff.findPriorOwnerApproval({ ...ROUTINE_ASK, question: "  PR #12의   보호 경로 병합을 진행할까요? " }, approved());
  assert.equal(r.decision, "reuse_unnecessary");
});

ok("RA-003 다른 대상(PR 번호 변경)이면 질문 허용", () => {
  const r = handoff.findPriorOwnerApproval({ ...ROUTINE_ASK, question: "PR #13의 보호 경로 병합을 진행할까요?" }, approved());
  assert.equal(r.decision, "ask");
});

ok("RA-004 다른 저장소면 질문 허용 (같은 질문 문구여도 대상이 다르다)", () => {
  const r = handoff.findPriorOwnerApproval({ ...ROUTINE_ASK, repo: "platform-infra" }, approved());
  assert.equal(r.decision, "ask");
});

ok("RA-005 Gate 질문은 기존 승인이 있어도 재사용하지 않는다 (gate 필드)", () => {
  const r = handoff.findPriorOwnerApproval({ ...ROUTINE_ASK, gate: "protected_path_merge" }, approved());
  assert.equal(r.decision, "ask", r.reason);
});

ok("RA-006 Gate 종류(kind gate)·알 수 없는 gate 이름도 재사용하지 않는다", () => {
  assert.equal(handoff.findPriorOwnerApproval({ ...ROUTINE_ASK, kind: "gate" }, approved()).decision, "ask");
  assert.equal(handoff.findPriorOwnerApproval({ ...ROUTINE_ASK, gate: "unknown_gate" }, approved()).decision, "ask");
});

ok("RA-007 REQUIRED_GATES 전 항목은 routine이어도 기존 승인으로 재사용되지 않는다", () => {
  for (const gate of handoff.REQUIRED_GATES) {
    const r = handoff.findPriorOwnerApproval({ ...ROUTINE_ASK, gate }, approved());
    assert.equal(r.decision, "ask", `gate ${gate} must not be reused`);
  }
});

ok("RA-008 kind 미지정·routine이 아님이면 묻는다 (fail-closed)", () => {
  assert.equal(handoff.findPriorOwnerApproval({ ...ROUTINE_ASK, kind: undefined }, approved()).decision, "ask");
  assert.equal(handoff.findPriorOwnerApproval({ ...ROUTINE_ASK, kind: "permission" }, approved()).decision, "ask");
});

ok("RA-009 승인 범위 밖으로 표시되면 재사용하지 않는다", () => {
  assert.equal(handoff.findPriorOwnerApproval({ ...ROUTINE_ASK, inApprovedScope: false }, approved()).decision, "ask");
  assert.equal(handoff.findPriorOwnerApproval({ ...ROUTINE_ASK, inApprovedScope: undefined }, approved()).decision, "ask");
});

ok("RA-010 저장소가 없으면 같은 대상인지 확인 못 하므로 묻는다", () => {
  assert.equal(handoff.findPriorOwnerApproval({ ...ROUTINE_ASK, repo: "" }, approved()).decision, "ask");
  assert.equal(handoff.findPriorOwnerApproval({ ...ROUTINE_ASK, repo: undefined }, approved()).decision, "ask");
});

ok("RA-011 큐가 비었거나 기록이 없으면 질문 허용", () => {
  assert.equal(handoff.findPriorOwnerApproval(ROUTINE_ASK, []).decision, "ask");
  assert.equal(handoff.findPriorOwnerApproval(ROUTINE_ASK, approved({ question_hash: "0".repeat(64) })).decision, "ask");
});

ok("RA-012 승인 기록 읽기 실패(배열 아님·null 항목·깨진 항목)면 질문 허용", () => {
  assert.equal(handoff.findPriorOwnerApproval(ROUTINE_ASK, undefined).decision, "ask");
  assert.equal(handoff.findPriorOwnerApproval(ROUTINE_ASK, null).decision, "ask");
  assert.equal(handoff.findPriorOwnerApproval(ROUTINE_ASK, [null, 42, "x", {}]).decision, "ask");
});

ok("RA-013 같은 질문에 답이 여럿(라벨 충돌)이면 애매하므로 묻는다", () => {
  const items = [...approved(), ...approved({ answer_label: "보류", recorded_at: "2026-12-21T02:00:00.000Z" })];
  assert.equal(handoff.findPriorOwnerApproval(ROUTINE_ASK, items).decision, "ask");
});

ok("RA-014 자유 입력 답(선택지 라벨 아님)은 승인 근거가 아니다", () => {
  const r = handoff.findPriorOwnerApproval(ROUTINE_ASK, approved({ answer_label: "(자유 입력)" }));
  assert.equal(r.decision, "ask");
});

ok("RA-015 같은 답이 여러 번 기록되면 가장 최근 시각을 근거로 쓴다", () => {
  const items = [...approved({ recorded_at: "2026-12-20T00:00:00.000Z" }), ...approved({ recorded_at: "2026-12-21T03:00:00.000Z" })];
  const r = handoff.findPriorOwnerApproval(ROUTINE_ASK, items);
  assert.equal(r.decision, "reuse_unnecessary");
  assert.equal(r.evidence.recorded_at, "2026-12-21T03:00:00.000Z");
});

ok("RA-016 질문 본문이 없으면 판정 불가로 묻는다", () => {
  assert.equal(handoff.findPriorOwnerApproval({ kind: "routine", inApprovedScope: true, repo: "oh-my-ai" }, approved()).decision, "ask");
});

ok("RA-017 큐 해시 정규화가 판정 쪽과 같다 (queue.ownerQuestionHash 와 일치)", () => {
  // 판정 모듈은 큐 모듈을 import하지 않는다(순수 함수 유지). 두 쪽의 정규화가 같다는 것을 여기서 고정한다.
  const samples = ["  a  b\tc ", "PR #1 병합?", "한글 질문 — 공백\n줄바꿈"];
  for (const s of samples) {
    const r = handoff.findPriorOwnerApproval({ question: s, kind: "routine", inApprovedScope: true, repo: "r" },
      [{ question_hash: queue.ownerQuestionHash(s), answer_label: "예", repo: "r", recorded_at: "t" }]);
    assert.equal(r.decision, "reuse_unnecessary", `sample ${JSON.stringify(s)}`);
  }
});

ok("RA-018 큐 왕복: 기록된 결정이 읽기 전용 근거로 나오고 같은 질문만 재사용된다", () => {
  const repo = path.join(tmp, "product");
  fs.mkdirSync(repo);
  spawnSync("git", ["init", "-q"], { cwd: repo });
  const toolInput = { questions: [{ header: "병합", question: QUESTION, options: [{ label: "진행" }, { label: "보류" }] }] };
  const toolResponse = { answers: { [QUESTION]: "진행" } };
  const rec = queue.recordOwnerDecisions(repo, toolInput, toolResponse);
  assert.equal(rec.recorded, 1, `recorded ${rec.recorded} errorCode ${rec.errorCode}`);
  const evidence = queue.approvalEvidenceOwnerDecisions(repo);
  assert.equal(evidence.length, 1);
  assert.equal(evidence[0].question_hash, queue.ownerQuestionHash(QUESTION));
  const repoName = path.basename(repo);
  const same = handoff.findPriorOwnerApproval({ ...ROUTINE_ASK, repo: repoName }, evidence);
  assert.equal(same.decision, "reuse_unnecessary", same.reason);
  const other = handoff.findPriorOwnerApproval({ ...ROUTINE_ASK, repo: repoName, question: "PR #99 병합?" }, evidence);
  assert.equal(other.decision, "ask");
});

ok("RA-019 큐 읽기가 실패하는 위치(저장소 아님)에서는 빈 목록으로 읽혀 묻는다(fail-open 읽기, 판정은 ask)", () => {
  const plain = path.join(tmp, "plain");
  fs.mkdirSync(plain);
  const evidence = queue.approvalEvidenceOwnerDecisions(plain);
  assert.deepEqual(evidence, []);
  assert.equal(handoff.findPriorOwnerApproval(ROUTINE_ASK, evidence).decision, "ask");
});

// ---- 소통 규격 §6.2.2 ⓪ 단계 ----
ok("RA-020 §6.2.2에 기존 승인 기록 조회 단계가 ① 앞에 있다", () => {
  const spec = fs.readFileSync(path.join(root, "docs/harness/communication-spec.md"), "utf8");
  const step0 = spec.indexOf("⓪ 기존 승인 기록을 먼저 조회한다");
  const step1 = spec.indexOf("- ① 필수 Gate에 해당하거나");
  assert.ok(step0 >= 0, "step ⓪ missing");
  assert.ok(step1 > step0, "step ⓪ must precede ①");
  const section = spec.slice(spec.indexOf("#### 6.2.2 "), spec.indexOf("### 6.3 "));
  for (const phrase of ["Gate는 기존 승인이 있어도 재사용하지 않는다", "애매하면 묻는다", "Runtime 강제 증명이 아니다"]) {
    assert.ok(section.includes(phrase), `§6.2.2 must contain: ${phrase}`);
  }
});

console.log(failed === 0 ? "ALL PASS" : `FAILED: ${failed}`);
process.exitCode = failed === 0 ? 0 : 1;
