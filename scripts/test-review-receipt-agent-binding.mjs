#!/usr/bin/env node
// RPL-401: Claude 독립 검수 영수증의 reviewer nonce 를 검수 실행(agentId)에 결합하는 규칙 테스트.
// 임시 디렉터리만 쓴다. 실제 ~/.claude·GitHub 에는 접근하지 않는다(CLAUDE_CONFIG_DIR 을 임시 루트로 고정).
// 한계: 이 테스트는 같은 권한의 로컬 파일로 만든 결합을 통과시킨다(서명이 없어 위조 방지가 아니다).
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as RR from "./lib/review-receipt.mjs";
import { agentBindingProblem, bindClaudeReviewer, bindingRoot, findSubagentFiles, makeReviewerNonce, nonceDigest, parseReviewerNonce, receiptDigest } from "./lib/review-receipt-agent-binding.mjs";
import { writeBoundReceipt, writeAgentTranscripts, fixtureClaudeConfigDir } from "./lib/claude-binding-test-fixture.mjs";

const REPO = "ranikun-labs/oh-my-ai";
const PR = 7;
const SHA = "a".repeat(40);
const stateHome = mkdtempSync(join(tmpdir(), "rpl401-binding-"));
const emptyCfg = join(stateHome, "no-policy");
const env = { ...process.env, XDG_STATE_HOME: stateHome, XDG_CONFIG_HOME: emptyCfg, HOME: stateHome };
delete env.OH_MY_AI_STATE_ROOT;
delete env.OH_MY_AI_MODEL_POLICY;
const ROOT = RR.receiptRoot(env);
env.CLAUDE_CONFIG_DIR = fixtureClaudeConfigDir(ROOT);
const PROJECTS = join(env.CLAUDE_CONFIG_DIR, "projects");

// 가드가 통과하는 gate 영수증(기존 test-review-receipt 의 good() 과 같은 모양). reviewer_id 는 픽스처가 nonce 로 맞춘다.
const good = (o = {}) => ({
  repo: REPO, pr: PR, head_sha: SHA, verdict: "MERGE_READY", grade: "gate",
  reviewer_provider: "claude", reviewer_model: "claude-opus-4", reviewer_effort: "medium",
  reviewer_effort_requested: "medium", reviewer_effort_effective: "medium", effort_evidence: "runtime_observed",
  round: 1, findings: { blocker: 0, major: 0, minor: 0 },
  reviewer_id: makeReviewerNonce({ pr: PR, sha: SHA, round: 1 }), writer_id: "writer-b",
  recorded_at: "2026-12-17T00:00:00Z", ...o,
});
const verify = () => RR.verifyReviewReceipt({ repo: REPO, pr: PR, sha: SHA, env, root: ROOT });
// 최신 영수증이 가리키는 원장 항목(결합 기록)을 읽는다.
const ledgerNonce = () => {
  const cur = JSON.parse(readFileSync(latestFile(), "utf8"));
  return JSON.parse(readFileSync(join(bindingRoot(ROOT), "nonces", `${nonceDigest(cur.reviewer_id)}.json`), "utf8"));
};
const transcriptOf = (rec) => join(PROJECTS, rec.project_dir, "subagents", `agent-${rec.agent_id}.jsonl`);
const metaOf = (rec) => join(PROJECTS, rec.project_dir, "subagents", `agent-${rec.agent_id}.meta.json`);
const parentOf = (rec) => join(PROJECTS, `${rec.project_dir}.jsonl`);
const latestFile = () => RR.receiptFilePath(ROOT, REPO, PR);

let n = 0;
const t = (name, fn) => { fn(); n++; console.log(`ok - ${name}`); };
const clear = () => rmSync(ROOT, { recursive: true, force: true });

t("nonce 형식: 발급한 값은 형식이 맞고 PR·SHA·round 를 되돌려 준다. 형식 위반은 거부한다", () => {
  const v = makeReviewerNonce({ pr: 12, sha: "b".repeat(40), round: 2 });
  assert.deepEqual(parseReviewerNonce(v), { pr: 12, sha12: "bbbbbbbbbbbb", round: 2 });
  assert.equal(parseReviewerNonce("reviewer-a"), null);
  assert.equal(parseReviewerNonce("rv-12-bbbbbbbbbbbb-r2-XYZ"), null);
  assert.equal(parseReviewerNonce(undefined), null);
});

t("정상: 영수증·검수 실행을 결합하면 병합 판정 검증이 통과한다", () => {
  clear();
  writeBoundReceipt(good(), { root: ROOT });
  const r = verify();
  assert.equal(r.ok, true, r.message);
});

t("결합 없음: 영수증만 있으면 날짜와 무관하게 거부한다(fail-closed)", () => {
  clear();
  const rec = good();
  RR.writeReviewReceipt(rec, { root: ROOT });
  const r = verify();
  assert.equal(r.ok, false);
  assert.equal(r.stopped_reason, RR.RECEIPT_REASON.rejected);
  assert.match(r.message, /결합 기록이 없습니다/);
});

t("영수증 변조: 결합 뒤 recorded_at 만 바꿔도 거부한다(내용 해시 불일치)", () => {
  clear();
  writeBoundReceipt(good(), { root: ROOT });
  // 이력(append-only)과 최신 파일을 같이 바꿔야 순서 검사를 넘고, 결합 해시 검사까지 도달한다.
  const cur = JSON.parse(readFileSync(latestFile(), "utf8"));
  const changed = JSON.stringify({ ...cur, recorded_at: "2026-12-18T00:00:00Z" });
  writeFileSync(latestFile(), changed);
  writeFileSync(join(RR.fullsDirPath(ROOT, REPO, PR), `00000001-${SHA}.json`), changed);
  const r = verify();
  assert.equal(r.ok, false);
  assert.match(r.message, /영수증 내용이 결합 시점과 다릅니다/);
});

t("재결합 차단: 결합 뒤 영수증 내용을 바꾸고 다시 bind 하면 기존 원장과 달라 거부한다(재사용 거부)", () => {
  clear();
  writeBoundReceipt(good(), { root: ROOT });
  const rec = ledgerNonce();
  const cur = JSON.parse(readFileSync(latestFile(), "utf8"));
  const changed = { ...cur, recorded_at: "2026-12-19T00:00:00Z" };
  assert.throws(() => bindClaudeReviewer({
    root: ROOT, projectsRoot: join(env.CLAUDE_CONFIG_DIR, "projects"), repo: REPO, pr: PR, sha: SHA, nonce: changed.reviewer_id, agentId: rec.agent_id, receipt: changed,
  }), /재사용 거부/);
});

t("검수 실행 불일치: transcript 의 agentId 가 원장과 다르면 거부한다", () => {
  clear();
  writeBoundReceipt(good(), { root: ROOT });
  const rec = ledgerNonce();
  const lines = readFileSync(transcriptOf(rec), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  lines[1].agentId = "a0000000000000000";
  writeFileSync(transcriptOf(rec), `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`);
  const r = verify();
  assert.equal(r.ok, false);
  assert.match(r.message, /agentId·sessionId 가 결합 대상과 다릅니다/);
});

t("독립성: 검수 실행이 독립 검수자가 아니면(meta agentType 이 다름) 거부한다", () => {
  clear();
  writeBoundReceipt(good(), { root: ROOT });
  const rec = ledgerNonce();
  const meta = JSON.parse(readFileSync(metaOf(rec), "utf8"));
  writeFileSync(metaOf(rec), JSON.stringify({ ...meta, agentType: "harness-writer" }));
  const r = verify();
  assert.equal(r.ok, false);
  assert.match(r.message, /독립 검수자\(independent-reviewer\)가 아닙니다/);
});

t("record 증거: 검수 실행에 record 가 2회 있으면 거부한다", () => {
  clear();
  writeBoundReceipt(good(), { root: ROOT });
  const rec = ledgerNonce();
  const lines = readFileSync(transcriptOf(rec), "utf8").split("\n").filter(Boolean);
  const again = lines[1];
  writeFileSync(transcriptOf(rec), `${lines.join("\n")}\n${again}\n`);
  const r = verify();
  assert.equal(r.ok, false);
  assert.match(r.message, /record 호출이 2회/);
});

t("record 증거: 기록 인자(verdict)가 영수증과 다르면 거부한다", () => {
  clear();
  writeBoundReceipt(good(), { root: ROOT });
  const rec = ledgerNonce();
  const text = readFileSync(transcriptOf(rec), "utf8").replace("--verdict MERGE_READY", "--verdict CHANGES_REQUIRED");
  writeFileSync(transcriptOf(rec), text);
  const r = verify();
  assert.equal(r.ok, false);
  assert.match(r.message, /record 인자 --verdict 가 영수증과 다릅니다/);
});

t("transcript 없음·심볼릭 링크: fail-closed 로 거부한다", () => {
  clear();
  writeBoundReceipt(good(), { root: ROOT });
  const rec = ledgerNonce();
  const saved = readFileSync(transcriptOf(rec), "utf8");
  unlinkSync(transcriptOf(rec));
  let r = verify();
  assert.equal(r.ok, false);
  assert.match(r.message, /transcript 가 없거나/);
  const other = join(stateHome, "elsewhere.jsonl");
  writeFileSync(other, saved);
  symlinkSync(other, transcriptOf(rec));
  r = verify();
  assert.equal(r.ok, false);
  assert.match(r.message, /transcript 가 없거나/);
});

t("bind 전용 대조: 부모 세션의 Agent 결과 agentId 가 다르면 bind 가 거부하고 원장을 쓰지 않는다", () => {
  clear();
  const rec = good();
  RR.writeReviewReceipt(rec, { root: ROOT });
  const agentId = writeAgentTranscripts(rec, { root: ROOT });
  const [hit] = findSubagentFiles(PROJECTS, agentId);
  const parentFile = join(PROJECTS, `${hit.projectDir}.jsonl`);
  const realParent = readFileSync(parentFile, "utf8");
  // 부모 세션의 Agent 결과 agentId 를 다른 값으로 바꾼다(검수 실행 파일은 그대로다).
  writeFileSync(parentFile, realParent.replace(`"toolUseResult":{"agentId":"${agentId}"}`, '"toolUseResult":{"agentId":"a1111111111111111"}'));
  assert.throws(() => bindClaudeReviewer({
    root: ROOT, projectsRoot: PROJECTS, repo: REPO, pr: PR, sha: SHA, nonce: rec.reviewer_id, agentId, receipt: rec,
  }), /결과 agentId/);
  assert.equal(existsSync(join(bindingRoot(ROOT), "nonces", `${nonceDigest(rec.reviewer_id)}.json`)), false, "거부된 bind 는 원장을 남기지 않는다");
});

t("가드는 부모 세션을 다시 읽지 않는다(bind 전용): 결합 뒤 부모 transcript 를 바꿔도 가드는 통과한다", () => {
  clear();
  writeBoundReceipt(good(), { root: ROOT });
  const rec = ledgerNonce();
  writeFileSync(parentOf(rec), "not-json\n");
  const r = verify();
  assert.equal(r.ok, true, r.message);
});

// RPL-401 MAJOR-1 회귀: 실측 189MB 규모의 부모 세션 transcript 도 bind 가 성공해야 한다.
// 수정 전에는 32MB 상한 때문에 "부모 세션 transcript 가 없습니다"로 거부되었다(FAIL). 수정 뒤 PASS.
t("RPL-401 MAJOR-1: 32MB 를 넘는 부모 세션 transcript 도 bind 가 성공한다(수정 전 FAIL·수정 후 PASS)", () => {
  clear();
  const rec = good();
  RR.writeReviewReceipt(rec, { root: ROOT });
  const agentId = writeAgentTranscripts(rec, { root: ROOT });
  const [hit] = findSubagentFiles(PROJECTS, agentId);
  const parentFile = join(PROJECTS, `${hit.projectDir}.jsonl`);
  const filler = `${JSON.stringify({ sessionId: hit.session, type: "user", message: { role: "user", content: "x".repeat(1024 * 1024) } })}\n`;
  writeFileSync(parentFile, readFileSync(parentFile, "utf8") + filler.repeat(40));
  assert.ok(statSync(parentFile).size > 32 * 1024 * 1024, "픽스처 부모 transcript 가 32MB 를 넘어야 한다");
  bindClaudeReviewer({ root: ROOT, projectsRoot: PROJECTS, repo: REPO, pr: PR, sha: SHA, nonce: rec.reviewer_id, agentId, receipt: rec });
  assert.equal(verify().ok, true);
});

t("RPL-401 MAJOR-1: 부모 상한은 주입할 수 있고, 넘으면 fail-closed 로 bind 를 거부한다", () => {
  clear();
  const rec = good();
  RR.writeReviewReceipt(rec, { root: ROOT });
  const agentId = writeAgentTranscripts(rec, { root: ROOT });
  assert.throws(() => bindClaudeReviewer({
    root: ROOT, projectsRoot: PROJECTS, repo: REPO, pr: PR, sha: SHA, nonce: rec.reviewer_id, agentId, receipt: rec, parentMaxBytes: 10,
  }), /상한을 넘었습니다|없거나/);
  assert.equal(existsSync(join(bindingRoot(ROOT), "nonces", `${nonceDigest(rec.reviewer_id)}.json`)), false);
});

// RPL-401 MINOR-2: nonce 형식은 CLI 발급 형식(16자리 hex)으로 고정한다.
t("RPL-401 MINOR-2: nonce 뒤 부분은 16자리 hex 만 인정한다", () => {
  assert.notEqual(parseReviewerNonce("rv-12-bbbbbbbbbbbb-r2-0123456789abcdef"), null);
  assert.equal(parseReviewerNonce("rv-12-bbbbbbbbbbbb-r2-abcdef12"), null, "8자리는 거부");
  assert.equal(parseReviewerNonce("rv-12-bbbbbbbbbbbb-r2-0123456789ABCDEF"), null, "대문자는 거부");
});

// RPL-401 MINOR-3: grep 같은 다른 명령에 record 문자열만 들어간 경우는 record 로 세지 않는다.
t("RPL-401 MINOR-3: grep 명령에 record 문자열만 있으면 record 호출 0회로 거부한다", () => {
  clear();
  writeBoundReceipt(good(), { root: ROOT });
  const rec = ledgerNonce();
  const text = readFileSync(transcriptOf(rec), "utf8").replace("node scripts/review-receipt.mjs record", "grep -c review-receipt.mjs record");
  writeFileSync(transcriptOf(rec), text);
  const r = verify();
  assert.equal(r.ok, false);
  assert.match(r.message, /record 호출이 0회/);
});

t("영수증 digest 는 JSON 내용에 따라 달라진다(결합 기록의 비교 기준)", () => {
  assert.notEqual(receiptDigest(good()), receiptDigest(good({ round: 2 })));
  assert.equal(typeof agentBindingProblem, "function");
});

// RPL-401 후속 회귀: 검수 실행 agentId 가 Writer id 와 같으면 거부한다.
// bind(:299)와 verify(:338) 두 검사를 각각 직접 친다. 부모·서브 transcript 와 프롬프트는 픽스처가 같은 값으로 맞춘다.
t("Writer=Reviewer 차단(bind): agentId 가 writer_id 와 같으면 bind 가 거부하고 원장을 쓰지 않는다", () => {
  clear();
  const base = good();
  const agentId = writeAgentTranscripts(base, { root: ROOT });
  const same = { ...base, writer_id: agentId };
  writeAgentTranscripts(same, { root: ROOT });
  RR.writeReviewReceipt(same, { root: ROOT });
  assert.throws(() => bindClaudeReviewer({
    root: ROOT, projectsRoot: PROJECTS, repo: REPO, pr: PR, sha: SHA, nonce: same.reviewer_id, agentId, receipt: same,
  }), /Writer 와 Reviewer 가 같은 실행입니다/);
  assert.equal(existsSync(join(bindingRoot(ROOT), "nonces", `${nonceDigest(same.reviewer_id)}.json`)), false, "거부된 bind 는 nonce 원장을 남기지 않는다");
  assert.equal(existsSync(join(bindingRoot(ROOT), "agents", `${agentId}.json`)), false, "거부된 bind 는 agent 원장을 남기지 않는다");
});

t("Writer=Reviewer 차단(verify): 원장과 영수증을 같은 Writer 로 맞춰 바꿔도 verify 가 거부한다", () => {
  clear();
  writeBoundReceipt(good(), { root: ROOT });
  const rec = ledgerNonce();
  const cur = JSON.parse(readFileSync(latestFile(), "utf8"));
  // 영수증 writer 와 원장 writer 를 agentId 로 맞추고, 원장의 영수증 해시도 새 내용에 맞춘다(위조 흉내).
  const changed = { ...cur, writer_id: rec.agent_id };
  writeFileSync(latestFile(), JSON.stringify(changed));
  writeFileSync(join(RR.fullsDirPath(ROOT, REPO, PR), `00000001-${SHA}.json`), JSON.stringify(changed));
  const ledgerFile = join(bindingRoot(ROOT), "nonces", `${nonceDigest(cur.reviewer_id)}.json`);
  writeFileSync(ledgerFile, JSON.stringify({ ...rec, writer_id: rec.agent_id, receipt_sha256: receiptDigest(changed) }));
  const r = verify();
  assert.equal(r.ok, false);
  assert.match(r.message, /Writer 와 Reviewer 가 같은 실행입니다/);
});

clear();
rmSync(stateHome, { recursive: true, force: true });
console.log(`all ${n} agent-binding checks passed`);
