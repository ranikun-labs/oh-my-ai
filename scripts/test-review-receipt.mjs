#!/usr/bin/env node
// RPL-366: 독립 검수 영수증 검증·병합 훅·pr-finish 연결 테스트.
// 임시 XDG_STATE_HOME만 쓰며 실제 ~/.local·~/.claude 는 건드리지 않는다. 실제 GitHub 에는 접근하지 않는다(가짜 gh).
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, existsSync, writeFileSync, mkdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import * as RR from "./lib/review-receipt.mjs";
import { evaluateMergeReceiptGuard } from "./lib/review-receipt-merge-guard.mjs";
import { verifyReviewReceipt, writeReviewReceipt, receiptRoot, receiptFilePath, loadPrHistory, isValidRepo, isBoundaryPath, DEFAULT_POLICY_PATH } from "./lib/review-receipt.mjs";
import { finishPr, EXIT, exitCodeFor } from "./pr-finish.mjs";
import { parseCliArgs, runRecord } from "./review-receipt.mjs";
import { writeBoundReceipt, writeAgentTranscripts, fixtureClaudeConfigDir } from "./lib/claude-binding-test-fixture.mjs";
import { bindClaudeReviewer, findSubagentFiles, makeReviewerNonce } from "./lib/review-receipt-agent-binding.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const CLI = resolve(here, "review-receipt.mjs");
const HOOK = resolve(here, "oh-my-ai.mjs");
const REPO = "ranikun-labs/oh-my-ai";
const PR = 7;
const SHA = "a".repeat(40);
const OTHER = "b".repeat(40);
const MERGE_SHA = "c".repeat(40);

const stateHome = mkdtempSync(join(tmpdir(), "rpl366-state-"));
// RPL-395: 실제 개인 모델 정책(XDG_CONFIG_HOME)을 읽지 않도록 빈 설정 디렉터리를 쓴다. 이 기본 env는 legacy 판정이다.
const emptyConfig = join(stateHome, "no-policy-config");
const env = { ...process.env, XDG_STATE_HOME: stateHome, XDG_CONFIG_HOME: emptyConfig, HOME: stateHome };
// RPL-401: Claude 영수증은 검수 실행(agentId) 결합이 필요하다. 결합 fixture 는 이 임시 설정 디렉터리에 만든다.
env.CLAUDE_CONFIG_DIR = fixtureClaudeConfigDir(receiptRoot(env));
delete env.OH_MY_AI_STATE_ROOT;
// RPL-366 D-m01: CLI verify 는 PR base 와 하네스 dev SHA 를 GitHub API 에서 받는다. 테스트는 PATH 앞의 모의 gh 로만 답하게 한다.
// 모의 gh 는 base 이름·base SHA·하네스 dev SHA(로컬 신뢰 ref 와 같은 값)만 준다. 거부 조건은 그대로다.
const FAKE_GH = [
  "#!/bin/sh",
  "case \"$*\" in",
  "  *git/ref/heads/dev*) echo \"$FAKE_GH_HARNESS_DEV\" ;;",
  "  *.base.ref*) echo dev ;;",
  "  *.base.sha*) echo \"$FAKE_GH_BASE_SHA\" ;;",
  // RPL-526 M-02: 병합 사실(PR 상세·파일·비교·main 끝)도 답한다. 변경 파일은 문서 하나(보호 대상 아님), 작성자는 ai-writer.
  "  *git/ref/heads/main*) echo \"dddddddddddddddddddddddddddddddddddddddd\" ;;",
  "  *compare/*) echo ahead ;;",
  "  *pulls/7/files*) printf 'docs/context/x.md\\t\\n' ;;",
  "  *pulls/7) printf '%s' '{\"state\":\"open\",\"base\":{\"ref\":\"dev\",\"sha\":\"'\"$FAKE_GH_BASE_SHA\"'\",\"repo\":{\"full_name\":\"ranikun-labs/oh-my-ai\"}},\"head\":{\"ref\":\"feat\",\"sha\":\"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\",\"repo\":{\"full_name\":\"ranikun-labs/oh-my-ai\"}},\"mergeable\":true,\"mergeable_state\":\"clean\",\"changed_files\":1,\"user\":{\"login\":\"ai-writer\"}}' ;;",
  "  *) echo \"모의 gh: 처리하지 않는 호출\" >&2; exit 1 ;;",
  "esac",
  "",
].join("\n");
const fakeBin = join(stateHome, "fake-bin");
mkdirSync(fakeBin, { recursive: true });
writeFileSync(join(fakeBin, "gh"), FAKE_GH, { mode: 0o755 });
env.PATH = `${fakeBin}${delimiter}${env.PATH ?? ""}`;
env.FAKE_GH_HARNESS_DEV = RR.harnessSnapshot().sha;
env.FAKE_GH_BASE_SHA = "3".repeat(40);
delete env.OH_MY_AI_MODEL_POLICY;
const ROOT = receiptRoot(env);

// RPL-460: 강도 증거 필드. 기본 픽스처는 "런타임이 요청 강도를 그대로 확인한" 영수증이다(effective=요청값, runtime_observed).
// 증거 필드를 직접 지정하면(예: UNKNOWN) 그 값을 그대로 쓴다. 옛 영수증 모양은 oldStyle()로 만든다.
const EFFORT_EVIDENCE_KEYS = ["reviewer_effort_requested", "reviewer_effort_effective", "effort_evidence"];
const withBase = (o = {}) => ({
  repo: REPO,
  pr: PR,
  head_sha: SHA,
  verdict: "MERGE_READY",
  grade: "gate",
  reviewer_model: "claude-opus-4",
  reviewer_effort: "medium",
  round: 1,
  findings: { blocker: 0, major: 0, minor: 1 },
  reviewer_id: "reviewer-a",
  writer_id: "writer-b",
  recorded_at: new Date().toISOString(),
  ...o,
});
const good = (o = {}) => {
  const r = withBase(o);
  if (EFFORT_EVIDENCE_KEYS.some((k) => k in o)) return r;
  return { ...r, reviewer_effort_requested: r.reviewer_effort, reviewer_effort_effective: r.reviewer_effort, effort_evidence: "runtime_observed" };
};
// 옛 영수증 모양(필드 1개: reviewer_effort). 증거 필드를 모두 뺀다.
const oldStyle = (o = {}) => {
  const r = good(o);
  for (const k of EFFORT_EVIDENCE_KEYS) delete r[k];
  return r;
};
// oldStyle 결과를 그대로 저장한다(putReceipt 는 good()을 다시 씌우므로 옛 모양이 사라진다).
const putLegacy = (r) => writeBoundReceipt(r, { root: ROOT });
const putReceipt = (o = {}) => writeBoundReceipt(good(o), { root: ROOT });
// 쓰기 쪽 형식 검사를 우회해 깨진 영수증 파일을 그대로 둔다(읽기 쪽 검사를 시험하려는 용도).
const putRaw = (o) => {
  const file = receiptFilePath(ROOT, REPO, PR);
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, JSON.stringify(o));
};
const clearReceipts = () => rmSync(join(ROOT, REPO.split("/")[0]), { recursive: true, force: true });
// RPL-526 R3(픽스처 주입 전용): base 가 주어진 판정은 PR 사실(HEAD·Base 이름·Base SHA)을 대조한다.
// 이 래퍼는 호출자가 사실·Base SHA 를 주지 않았을 때만, 같은 base 의 고정 사실(문서만 변경, 작성자 있음)을 채운다. 기대값과 단언은 그대로다.
const T_BASE_SHA = "4".repeat(40);
const verifyBased = (o) => verifyReviewReceipt(o.base === undefined || o.prFacts ? o : {
  ...o,
  baseSha: o.baseSha ?? T_BASE_SHA,
  prFacts: () => ({ headSha: o.sha, baseRef: o.base, baseSha: o.baseSha ?? T_BASE_SHA, files: ["docs/context/x.md"], prAuthor: "ai-writer" }),
});
const verify = (sha = SHA, pr = PR) => verifyReviewReceipt({ repo: REPO, pr, sha, env, root: ROOT });

let n = 0;
const t = (name, fn) => { fn(); n++; console.log(`ok - ${name}`); };

// ---- 0. RPL-395 비공개 review_grades 판정 픽스처(가짜 모델 이름만 사용) ----
const PRIV_MODELS = [
  { provider: "openai", family: "fam-a", version: "1", id: "prov-a-m1", enabled: true,
    efforts: { low: true, medium: true, high: true, xhigh: true, max: false }, modes: { standard: true, fast: false } },
  { provider: "anthropic", family: "fam-b", version: "1", id: "prov-b-m2", enabled: true,
    efforts: { low: true, medium: true, high: true, xhigh: false, max: false }, modes: { standard: true, fast: false } },
  { provider: "anthropic", family: "fam-c", version: "1", id: "prov-c-m3", enabled: false,
    efforts: { low: true, medium: true, high: true, xhigh: false, max: false }, modes: { standard: true, fast: false } },
];
const PRIV_GRADES = {
  low: [{ provider: "anthropic", model: "prov-b-m2", effort: "low" }],
  standard: [{ provider: "openai", model: "prov-a-m1", effort: "low" }],
  high: [{ provider: "openai", model: "prov-a-m1", effort: "medium" }],
  gate: [{ provider: "openai", model: "prov-a-m1", effort: "high" }, { provider: "anthropic", model: "prov-b-m2", effort: "high" }],
  expert: [{ provider: "openai", model: "prov-a-m1", effort: "xhigh" }],
};
const privPolicy = (o = {}) => ({
  schema_version: 1, policy_version: "priv-v1", previous_version: null,
  status: "ACTIVE", approved_by: "owner-fixture", approved_at: "2026-12-08T00:00:00Z",
  models: PRIV_MODELS, roles: {}, review_grades: PRIV_GRADES, ...o,
});
// 픽스처 정책을 임시 설정 디렉터리에 쓰고, 그 설정을 읽는 env 를 돌려준다.
function privEnvWith(policyObj, name) {
  const cfg = join(stateHome, `cfg-${name}`);
  mkdirSync(join(cfg, "oh-my-ai"), { recursive: true });
  writeFileSync(join(cfg, "oh-my-ai", "model-policy.json"), JSON.stringify(policyObj));
  return { ...env, XDG_CONFIG_HOME: cfg };
}
const privEnv = privEnvWith(privPolicy(), "ok");
const verifyIn = (e, sha = SHA) => verifyReviewReceipt({ repo: REPO, pr: PR, sha, env: e, root: ROOT });
const codexGate = (o = {}) => good({ grade: "gate", reviewer_provider: "codex", reviewer_model: "prov-a-m1", reviewer_effort: "high", ...o });
// RPL-401 MAJOR-2: codex 영수증은 실행 결과 바인딩(repo·PR·HEAD·검수자)과 성공 관측이 있어야 병합 경로를 통과한다.
const codexRunnerBound = {
  codex_runner_binding: { repo: REPO, pr: PR, sha: SHA, reviewer_id: "reviewer-a", thread_id: "thr-1", turn_id: "turn-1" },
  codex_runner_observation: { ok: true },
};
const codexGateBound = (o = {}) => codexGate({ ...codexRunnerBound, ...o });

// ---- 0b. RPL-421: 영수증 provider(claude|codex) → 비공개 정책 provider(anthropic|openai) 매핑 ----
// 실패를 세며 끝까지 돌린다(master 에서 FAIL→PASS 건수를 셀 수 있게). 마지막에 실패가 0이어야 통과한다.
{
  const rpl421Fail = [];
  const check421 = (name, fn) => {
    try { fn(); n++; console.log(`ok - ${name}`); }
    catch (e) { rpl421Fail.push(name); console.log(`not ok - ${name}: ${String(e.message).split("\n")[0]}`); }
  };
  const efforts = { low: true, medium: true, high: true, xhigh: false, max: false };
  const modes = { standard: true, fast: false };
  // 가짜 ID(fx-*)만 쓴다. 실제 모델 이름은 공개 테스트에 넣지 않는다.
  const R21_MODELS = [
    { provider: "anthropic", family: "fx-opus", version: "5", id: "fx-opus-5", enabled: true, efforts, modes },
    { provider: "openai", family: "fx-sol", version: "6", id: "fx-sol-6", enabled: true, efforts, modes },
  ];
  const R21_GRADES = {
    high: [{ provider: "anthropic", model: "fx-opus-5", effort: "low" }],
    gate: [{ provider: "anthropic", model: "fx-opus-5", effort: "medium" }, { provider: "openai", model: "fx-sol-6", effort: "medium" }],
  };
  // ACTIVE 비공개 정책 픽스처를 임시 설정 디렉터리에 쓴다(실제 ~/.config 는 건드리지 않는다).
  const r21Env = (name) => {
    const cfg = join(stateHome, `cfg-rpl421-${name}`);
    mkdirSync(join(cfg, "oh-my-ai"), { recursive: true });
    writeFileSync(join(cfg, "oh-my-ai", "model-policy.json"), JSON.stringify({
      schema_version: 1, policy_version: "rpl421-v1", previous_version: null, status: "ACTIVE",
      approved_by: "owner-fixture", approved_at: "2026-12-08T00:00:00Z", models: R21_MODELS, roles: {}, review_grades: R21_GRADES,
    }));
    return { ...env, XDG_CONFIG_HOME: cfg };
  };
  const r21 = r21Env("main");
  const rec = (o) => { clearReceipts(); putReceipt(good(o)); return verifyIn(r21); };

  check421("RPL-421 claude(anthropic) opus medium 은 gate 영수증을 통과한다", () => {
    const r = rec({ grade: "gate", reviewer_provider: "claude", reviewer_model: "fx-opus-5", reviewer_effort: "medium" });
    assert.equal(r.ok, true, r.message);
  });
  check421("RPL-421 claude(anthropic) opus low 은 high 는 통과하지만 gate 는 거부한다(하향 금지)", () => {
    const hi = rec({ grade: "high", reviewer_provider: "claude", reviewer_model: "fx-opus-5", reviewer_effort: "low" });
    assert.equal(hi.ok, true, hi.message);
    const g = rec({ grade: "gate", reviewer_provider: "claude", reviewer_model: "fx-opus-5", reviewer_effort: "low" });
    assert.equal(g.ok, false);
    assert.equal(g.stopped_reason, "review_receipt_insufficient");
    assert.match(g.message, /high 등급까지만 허용됩니다/);
  });
  // RPL-401 MAJOR-2: Codex 실행 결과(바인딩 + 성공 관측) 없이 기록한 codex 영수증은 gate 여도 병합 경로에서 거부한다(강화).
  check421("RPL-421 codex(openai) fx-sol-6 medium 은 Codex 실행 결과 없이는 gate 영수증이어도 거부한다(RPL-401 MAJOR-2)", () => {
    const r = rec({ grade: "gate", reviewer_provider: "codex", reviewer_model: "fx-sol-6", reviewer_effort: "medium" });
    assert.equal(r.ok, false);
    assert.equal(r.stopped_reason, "review_receipt_rejected");
    assert.match(r.message, /Codex 실행 결합 없음/);
  });
  check421("RPL-421 정책에 없는 provider 조합은 거부한다(codex 라벨에 anthropic 모델을 섞을 수 없다)", () => {
    const r = rec({ grade: "gate", reviewer_provider: "codex", reviewer_model: "fx-opus-5", reviewer_effort: "medium" });
    assert.equal(r.ok, false);
    assert.equal(r.stopped_reason, "review_receipt_insufficient");
  });
  check421("RPL-421 정책 provider 이름(anthropic·openai)은 영수증 provider 로 인정하지 않는다", () => {
    // 쓰기 쪽 형식 검사가 먼저 막으므로 putRaw 로 깨진 영수증을 그대로 두고 읽기 쪽 판정을 시험한다.
    const rawRec = (o) => { clearReceipts(); putRaw(good(o)); return verifyIn(r21); };
    assert.equal(rawRec({ grade: "gate", reviewer_provider: "anthropic", reviewer_model: "fx-opus-5", reviewer_effort: "medium" }).stopped_reason, "review_receipt_invalid");
    assert.equal(rawRec({ grade: "gate", reviewer_provider: "openai", reviewer_model: "fx-sol-6", reviewer_effort: "medium" }).stopped_reason, "review_receipt_invalid");
  });
  check421("RPL-421 목록에 없는 조합은 거부하고 메시지에 영수증 이름과 정책 이름이 함께 나온다", () => {
    const miss = rec({ grade: "gate", reviewer_provider: "codex", reviewer_model: "fx-sol-6", reviewer_effort: "low" });
    assert.equal(miss.stopped_reason, "review_receipt_insufficient");
    assert.match(miss.message, /codex\(openai\)\/fx-sol-6@low/);
    const claudeMiss = rec({ grade: "gate", reviewer_provider: "claude", reviewer_model: "fx-opus-5", reviewer_effort: "high" });
    assert.match(claudeMiss.message, /claude\(anthropic\)\/fx-opus-5@high/);
  });
  check421("RPL-421 legacy(비공개 정책 없음)는 그대로다: Claude opus medium gate 통과, codex 는 거부", () => {
    clearReceipts(); putReceipt(good({ grade: "gate", reviewer_provider: "claude", reviewer_model: "opus", reviewer_effort: "medium" }));
    assert.equal(verifyIn(env).ok, true);
    clearReceipts(); putReceipt(good({ grade: "gate", reviewer_provider: "codex", reviewer_model: "fx-sol-6", reviewer_effort: "medium" }));
    const cx = verifyIn(env);
    assert.equal(cx.stopped_reason, "review_receipt_insufficient");
    assert.match(cx.message, /비공개 review_grades가 필요/);
  });
  clearReceipts();
  assert.deepEqual(rpl421Fail, [], `RPL-421 실패 ${rpl421Fail.length}건`);
}

// ---- 1. 영수증 검증 ----
t("영수증이 없으면 거부한다(review_receipt_missing)", () => {
  clearReceipts();
  const r = verify();
  assert.equal(r.ok, false);
  assert.equal(r.stopped_reason, "review_receipt_missing");
});

t("정상 gate 영수증은 통과한다", () => {
  clearReceipts(); putReceipt();
  assert.equal(verify().ok, true);
});

t("정상 low 영수증(sonnet)은 통과한다", () => {
  clearReceipts(); putReceipt({ grade: "low", reviewer_model: "sonnet", reviewer_effort: "low" });
  assert.equal(verify().ok, true);
});

t("정상 standard 영수증(opus, effort low)은 통과한다", () => {
  clearReceipts(); putReceipt({ grade: "standard", reviewer_model: "opus", reviewer_effort: "low" });
  assert.equal(verify().ok, true);
});

t("다른 SHA로 병합하려 하면 거부한다(review_receipt_mismatch)", () => {
  clearReceipts(); putReceipt({ head_sha: SHA });
  const r = verify(OTHER);
  assert.equal(r.stopped_reason, "review_receipt_mismatch");
});

t("영수증 HEAD와 대상 PR이 다르면 거부한다(review_receipt_mismatch)", () => {
  clearReceipts(); putReceipt({ pr: 8 });
  // 파일 경로는 PR 번호로 나뉘므로 PR 7 파일 안에 PR 8 내용을 넣어 본다.
  const file = receiptFilePath(ROOT, REPO, PR);
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, JSON.stringify(good({ pr: 8 })));
  assert.equal(verify().stopped_reason, "review_receipt_mismatch");
});

t("판정이 CHANGES_REQUIRED면 거부한다(review_receipt_rejected)", () => {
  clearReceipts(); putReceipt({ verdict: "CHANGES_REQUIRED" });
  assert.equal(verify().stopped_reason, "review_receipt_rejected");
});

t("MAJOR가 1건 이상이면 거부한다(review_receipt_rejected)", () => {
  clearReceipts(); putReceipt({ findings: { blocker: 0, major: 1, minor: 0 } });
  assert.equal(verify().stopped_reason, "review_receipt_rejected");
});

t("BLOCKER가 1건 이상이면 거부한다(review_receipt_rejected)", () => {
  clearReceipts(); putReceipt({ findings: { blocker: 1, major: 0, minor: 0 } });
  assert.equal(verify().stopped_reason, "review_receipt_rejected");
});

t("gate 등급을 sonnet으로 검수하면 거부한다(review_receipt_insufficient)", () => {
  clearReceipts(); putReceipt({ grade: "gate", reviewer_model: "sonnet", reviewer_effort: "high" });
  assert.equal(verify().stopped_reason, "review_receipt_insufficient");
});

t("gate 등급을 opus effort low로 검수하면 거부한다(review_receipt_insufficient)", () => {
  clearReceipts(); putReceipt({ grade: "gate", reviewer_model: "opus", reviewer_effort: "low" });
  assert.equal(verify().stopped_reason, "review_receipt_insufficient");
});

t("standard 등급을 sonnet으로 검수하면 거부한다(review_receipt_insufficient)", () => {
  clearReceipts(); putReceipt({ grade: "standard", reviewer_model: "sonnet", reviewer_effort: "high" });
  assert.equal(verify().stopped_reason, "review_receipt_insufficient");
});

t("low 등급을 haiku로 검수하면 거부한다(review_receipt_insufficient)", () => {
  clearReceipts(); putReceipt({ grade: "low", reviewer_model: "haiku", reviewer_effort: "low" });
  assert.equal(verify().stopped_reason, "review_receipt_insufficient");
});

t("서열에 없는 모델 이름은 거부한다(review_receipt_insufficient)", () => {
  clearReceipts(); putReceipt({ reviewer_model: "unknown-model-x" });
  assert.equal(verify().stopped_reason, "review_receipt_insufficient");
});

t("검수자와 작성자가 같으면 거부한다(review_receipt_rejected)", () => {
  clearReceipts(); putReceipt({ reviewer_id: "same", writer_id: "same" });
  assert.equal(verify().stopped_reason, "review_receipt_rejected");
});

t("reviewer_id가 없으면 거부한다(review_receipt_rejected)", () => {
  clearReceipts(); putReceipt({ reviewer_id: undefined });
  assert.equal(verify().stopped_reason, "review_receipt_rejected");
});

t("깨진 JSON 영수증은 거부한다(review_receipt_invalid)", () => {
  clearReceipts();
  const file = receiptFilePath(ROOT, REPO, PR);
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, "{\"repo\": ");
  assert.equal(verify().stopped_reason, "review_receipt_invalid");
});

t("필수 필드가 빠진 영수증은 거부한다(review_receipt_invalid)", () => {
  clearReceipts();
  const { round, ...rest } = good();
  const file = receiptFilePath(ROOT, REPO, PR);
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, JSON.stringify(rest));
  assert.equal(verify().stopped_reason, "review_receipt_invalid");
});

t("기록 시 원자적 쓰기 후 임시 파일을 남기지 않는다", () => {
  clearReceipts(); putReceipt();
  const dir = join(ROOT, REPO.split("/")[0], REPO.split("/")[1]);
  assert.deepEqual(readdirSync(dir).filter((f) => f.endsWith(".tmp")), []);
});

// ---- 2. 병합 훅 판정 ----
// RPL-495 후속: 훅은 PR base 를 조회한다. 테스트는 네트워크 대신 고정 base 를 주입한다(기본 master). null 은 조회 실패다.
let HOOK_BASE = "master";
// RPL-526 M-02: 병합 가드는 모든 병합 대상에서 PR 사실(HEAD·Base·파일·작성자)을 GitHub 에서 확인한다(보호 판정 fail-closed).
// 이 테스트는 네트워크 대신 같은 HEAD·Base 의 고정 사실(문서 파일만 변경)을 주입해 영수증 판정을 그대로 검사한다.
const HOOK_SHA_BASE = "c".repeat(40);
const HOOK_FACTS = () => ({ headSha: SHA, baseRef: HOOK_BASE, baseSha: HOOK_SHA_BASE, files: ["docs/context/x.md"], prAuthor: "ai-writer" });
const hook = (command, cwd = "/tmp") => evaluateMergeReceiptGuard({ tool_name: "Bash", tool_input: { command }, cwd }, env, { resolveBase: () => HOOK_BASE, resolveBaseSha: () => HOOK_SHA_BASE, prFacts: HOOK_FACTS });
const reasonOf = (out) => out?.hookSpecificOutput?.permissionDecisionReason ?? "";
const apiMerge = (sha) => `gh api -X PUT repos/${REPO}/pulls/${PR}/merge -f merge_method=rebase${sha === undefined ? "" : ` -f sha=${sha}`}`;

t("영수증 없는 API 병합 명령은 차단한다", () => {
  clearReceipts();
  const out = hook(apiMerge(SHA));
  assert.equal(out?.hookSpecificOutput?.permissionDecision, "deny");
  assert.match(reasonOf(out), /review_receipt_missing/);
});

t("영수증이 맞으면 API 병합 명령을 막지 않는다(기존 판정에 맡김)", () => {
  clearReceipts(); putReceipt();
  assert.equal(hook(apiMerge(SHA)), null);
});

t("다른 HEAD를 가리키는 API 병합 명령은 차단한다", () => {
  clearReceipts(); putReceipt();
  assert.equal(hook(apiMerge(OTHER))?.hookSpecificOutput?.permissionDecision, "deny");
});

t("sha 인자가 없는 API 병합 명령은 차단한다", () => {
  clearReceipts(); putReceipt();
  const out = hook(apiMerge());
  assert.equal(out?.hookSpecificOutput?.permissionDecision, "deny");
  assert.match(reasonOf(out), /sha 인자가 없거나/);
});

t("병합이 아닌 gh api 조회는 통과시킨다", () => {
  clearReceipts();
  assert.equal(hook(`gh api repos/${REPO}/pulls/${PR}`), null);
  assert.equal(hook(`gh api repos/${REPO}/pulls/${PR}/merge`), null); // GET 으로 병합 상태만 조회
});

t("병합이 아닌 명령(merge 단어만 포함)은 통과시킨다", () => {
  clearReceipts();
  assert.equal(hook("git log --merge --oneline"), null);
  assert.equal(hook("echo merge done"), null);
});

t("Bash가 아닌 도구 입력은 무시한다", () => {
  assert.equal(evaluateMergeReceiptGuard({ tool_name: "Write", tool_input: { command: apiMerge(SHA) } }, env), null);
  assert.equal(evaluateMergeReceiptGuard(null, env), null);
});

t("gh pr merge는 영수증이 없으면 차단한다", () => {
  clearReceipts();
  const out = hook(`gh pr merge ${PR} -R ${REPO} --match-head-commit ${SHA}`);
  assert.equal(out?.hookSpecificOutput?.permissionDecision, "deny");
});

t("gh pr merge에 SHA 고정 인자가 없으면 차단한다", () => {
  clearReceipts(); putReceipt();
  assert.equal(hook(`gh pr merge ${PR} -R ${REPO}`)?.hookSpecificOutput?.permissionDecision, "deny");
});

t("gh pr merge에 영수증과 SHA가 맞으면 통과시킨다(RPL-495 후속: --rebase 필수)", () => {
  clearReceipts(); putReceipt();
  assert.equal(hook(`gh pr merge ${PR} -R ${REPO} --rebase --match-head-commit ${SHA}`), null);
  assert.equal(hook(`gh pr merge ${PR} -R ${REPO} --match-head-commit ${SHA}`)?.hookSpecificOutput?.permissionDecision, "deny", "방식 생략은 거부");
});

// RPL-457: 변수를 쓴 gh api 라도 "확실한 읽기"(리터럴 GET 또는 메서드·본문 없음, 인용 경로)는 통과시킨다.
// 나머지(PATCH/PUT/POST/DELETE, 변수 메서드·플래그·헤더, 비인용 변수, graphql, 치환)는 계속 차단한다.
const denied = (cmd) => hook(cmd)?.hookSpecificOutput?.permissionDecision === "deny";

t("변수를 쓴 인용 경로 GET(메서드 없음)은 통과시킨다 (RPL-457)", () => {
  clearReceipts();
  assert.equal(hook(`gh api "repos/$REPO/pulls/$N" --jq .head.sha`), null);
  assert.equal(hook(`gh api -X GET "repos/$REPO/pulls/$N" --jq .head.sha`), null);
  assert.equal(hook(`gh api --method get "repos/\${REPO}/pulls/\${N}"`), null);
});

t("리터럴 GET + 본문 플래그(검색 쿼리)는 변수가 있어도 통과시킨다 (RPL-457)", () => {
  clearReceipts();
  assert.equal(hook(`gh api -X GET search/issues -f q="repo:$REPO is:pr"`), null);
});

t("변수를 쓴 PATCH·PUT·POST·DELETE는 차단한다 (RPL-457)", () => {
  clearReceipts();
  assert.equal(denied(`gh api -X PATCH "repos/$REPO/pulls/$N" -f title=x`), true);
  assert.equal(denied(`gh api -X POST "repos/$REPO/issues" -f title=x`), true);
  assert.equal(denied(`gh api -X DELETE "repos/$REPO/git/refs/heads/x"`), true);
  assert.equal(denied(`gh api -X PUT "repos/$REPO/pulls/$N/merge" -f sha=${SHA}`), true);
  assert.equal(denied(`gh api -X PUT "repos/\${REPO}/pulls/\${PR}/merge" -f sha=${SHA}`), true);
});

// RPL-457 R1: gh 는 짧은 플래그를 묶어 읽는다(-iXPUT = -i -X PUT). 묶음 안의 메서드·본문을 풀 수 없으면 차단한다.
t("묶음 짧은 플래그로 숨긴 PUT 병합은 변수 유무와 상관없이 차단한다 (RPL-457 R1)", () => {
  clearReceipts();
  assert.equal(denied(`gh api "repos/$REPO/pulls/1/merge" -iXPUT`), true);
  assert.equal(denied(`gh api "repos/$REPO/pulls/1/merge" --silent -iXPUT`), true);
  assert.equal(denied(`gh api -iX PUT "repos/$REPO/pulls/1/merge"`), true);
  assert.equal(denied(`gh api -iXPUT repos/${REPO}/pulls/${PR}/merge`), true);
  assert.equal(denied(`gh api -iX PUT repos/${REPO}/pulls/${PR}/merge`), true);
  assert.equal(denied(`gh api -iXPUT repos/${REPO}/pulls/${PR}/merge -f sha=${SHA}`), true);
});

t("묶음 짧은 플래그 안의 본문 플래그(-ifbody=x)는 POST 가 될 수 있어 차단한다 (RPL-457 R1)", () => {
  clearReceipts();
  assert.equal(denied(`gh api "repos/$REPO/issues/1/comments" -ifbody=x`), true);
  assert.equal(denied(`gh api -ifbody=x repos/${REPO}/issues/1/comments`), true);
});

t("단독 -i 와 값을 받는 짧은 플래그(-X·-f·-H 붙은 형태)는 변수 GET 을 막지 않는다 (RPL-457 R1)", () => {
  clearReceipts();
  assert.equal(hook(`gh api -i "repos/$REPO/pulls/$N"`), null);
  assert.equal(hook(`gh api -X GET -i "repos/$REPO/pulls/$N" --jq .head.sha`), null);
  assert.equal(hook(`gh api -XGET "repos/$REPO/pulls/$N"`), null);
});

t("-R 로 다른 저장소를 붙인 병합은 그 저장소 기준으로 영수증을 확인한다 (RPL-457 R1)", () => {
  clearReceipts(); putReceipt();
  // 영수증은 REPO 에만 있다. -Rother/repo 로 대상을 바꾸면 영수증이 없어 차단해야 한다.
  assert.equal(denied(`gh api -Rother/repo -X PUT repos/{owner}/{repo}/pulls/${PR}/merge -f sha=${SHA}`), true);
});

t("메서드 없이 본문 플래그만 쓴 변수 경로(암묵 POST)는 차단한다 (RPL-457)", () => {
  clearReceipts();
  assert.equal(denied(`gh api "repos/$REPO/pulls/$N" -f title=x`), true);
  assert.equal(denied(`gh api "repos/$REPO/pulls/$N" --raw-field title=x`), true);
});

t("--input 과 변수 메서드·플래그·헤더는 차단한다 (RPL-457)", () => {
  clearReceipts();
  assert.equal(denied(`gh api "repos/$REPO/pulls/1" --input "$F"`), true);
  assert.equal(denied(`gh api -X "$M" "repos/$REPO/pulls/1"`), true);
  assert.equal(denied(`gh api --method "$M" "repos/$REPO/pulls/1"`), true);
  assert.equal(denied(`gh api -X=$M "repos/$REPO/pulls/1"`), true);
  assert.equal(denied(`gh api "-X$M" "repos/$REPO/pulls/1"`), true);
  assert.equal(denied(`gh api -X GET "repos/$REPO/pulls/1" -H "$H"`), true);
  assert.equal(denied(`gh api "repos/$REPO/pulls/$N" -H "X-HTTP-Method-Override: PUT"`), true);
  assert.equal(denied(`gh api -X GET "repos/$REPO/pulls/$N" -H "X-HTTP-Method-Override: PUT"`), true);
  assert.equal(denied(`gh api -X GET "repos/$REPO/pulls/$N" -X PUT`), true);
});

t("명령 자체가 변수이거나 비인용 변수 경로면 차단한다 (RPL-457)", () => {
  clearReceipts();
  assert.equal(denied(`gh api $ARGS`), true);
  assert.equal(denied(`gh api repos/$X/pulls/1/merge -X PUT`), true);
  assert.equal(denied(`gh api repos/$X/pulls/1`), true);
  assert.equal(denied(`gh api "$ENDPOINT"`), true);
  assert.equal(denied(`gh api "$ENDPOINT" --jq .id`), true);
});

t("graphql 엔드포인트는 변수가 있으면 차단한다 (RPL-457)", () => {
  clearReceipts();
  assert.equal(denied(`gh api graphql -f query="$Q"`), true);
  assert.equal(denied(`gh api "graphql" -f query="$Q"`), true);
});

t("명령 치환·백틱·경로 탈출이 섞이면 차단한다 (RPL-457)", () => {
  clearReceipts();
  assert.equal(denied(`gh api "repos/$(echo x)/pulls/1" --jq .`), true);
  assert.equal(denied("gh api \"repos/`whoami`/pulls/1\" --jq ."), true);
  assert.equal(denied(`gh api "repos/$REPO/../../graphql" --jq .`), true);
});

// RPL-530: 경로 중간·끝에 따옴표 변수가 있는 읽기 전용 GET 과 gh 도움말은 통과시킨다(오탐 완화).
// 쓰기 형태(PUT·본문 플래그·merge 엔드포인트 변수·명령 위치 변수)는 기존처럼 계속 차단한다.
t("RPL-530: 경로 중간·끝 따옴표 변수 GET 은 통과시킨다", () => {
  clearReceipts();
  assert.equal(hook(`gh api "repos/o/r/pulls/$n"`), null);
  assert.equal(hook(`gh api "repos/o/r/pulls/$n" --jq .head.sha`), null);
  assert.equal(hook(`gh api "repos/o/r/commits/$s/check-runs"`), null);
  assert.equal(hook(`gh api -X GET "repos/o/r/pulls/$n/files"`), null);
  assert.equal(hook(`gh api --method get "repos/o/r/commits/$s/check-runs" --jq .total_count`), null);
  assert.equal(hook(`gh api "https://api.github.com/repos/o/r/pulls/$n"`), null);
});

t("RPL-530: gh --version 과 gh --help 는 통과시킨다", () => {
  clearReceipts();
  assert.equal(hook(`gh --version`), null);
  assert.equal(hook(`gh --help`), null);
});

t("RPL-530: 같은 경로라도 PUT·본문 플래그·merge 변수 경로는 계속 차단한다", () => {
  clearReceipts();
  assert.equal(denied(`gh api -X PUT "repos/o/r/pulls/$n" -f title=x`), true);
  assert.equal(denied(`gh api "repos/o/r/pulls/$n" -f title=x`), true);
  assert.equal(denied(`gh api "repos/o/r/pulls/$n" --raw-field title=x`), true);
  assert.equal(denied(`gh api "repos/o/r/pulls/$n/merge"`), true);
  assert.equal(denied(`gh api -X PUT "repos/o/r/pulls/$n/merge" -f sha=${SHA}`), true);
});

t("RPL-530: 명령 위치 변수와 판정 불가 gh 명령은 계속 차단한다", () => {
  clearReceipts();
  assert.equal(denied(`$CMD api "repos/o/r/pulls/$n"`), true);
  assert.equal(denied(`gh $SUB "repos/o/r/pulls/$n"`), true);
  assert.equal(denied(`gh api "users/$u"`), true);
  assert.equal(denied(`gh api "orgs/$o/repos"`), true);
  assert.equal(denied(`gh --version && gh api -X PUT repos/o/r/pulls/1/merge -f sha=${SHA}`), true);
});

t("체인된 명령 안의 병합도 차단한다", () => {
  clearReceipts();
  const out = hook(`cd /tmp && ${apiMerge(SHA)}`);
  assert.equal(out?.hookSpecificOutput?.permissionDecision, "deny");
});

t("PR 번호를 알 수 없는 gh pr merge(브랜치 이름)는 차단한다", () => {
  clearReceipts();
  assert.equal(hook(`gh pr merge my-branch -R ${REPO} --match-head-commit ${SHA}`)?.hookSpecificOutput?.permissionDecision, "deny");
});

// ---- 2b. 우회 형태(RPL-366 F1): 병합인데 통과하면 안 되는 형태 ----
{
  const SHA_OK = SHA;
  const api = `repos/${REPO}/pulls/${PR}/merge`;
  const bypass = [
    ["환경변수 접두사(API)", `GH_TOKEN=x gh api -X PUT ${api} -f sha=${SHA_OK}`],
    ["환경변수 접두사(pr merge, GH_REPO)", `GH_REPO=${REPO} gh pr merge ${PR} --rebase --match-head-commit ${SHA_OK}`],
    ["env 래퍼", `env gh api -X PUT ${api} -f sha=${SHA_OK}`],
    ["command 래퍼", `command gh pr merge ${PR} -R ${REPO} --rebase --match-head-commit ${SHA_OK}`],
    ["절대경로 gh", `/usr/bin/gh api -X PUT ${api} -f sha=${SHA_OK}`],
    ["bash -c 큰따옴표(API)", `bash -c "gh api -X PUT ${api} -f sha=${SHA_OK}"`],
    ["bash -c 작은따옴표(API)", `bash -c 'gh api -X PUT ${api} -f sha=${SHA_OK}'`],
    ["bash -c(pr merge, sha 없음)", `bash -c "gh pr merge ${PR} -R ${REPO} --rebase"`],
    ["줄 이어쓰기", `gh api -X PUT \\\n${api} -f sha=${SHA_OK}`],
    ["쿼리 문자열", `gh api -X PUT 'repos/${REPO}/pulls/${PR}/merge?x=1' -f sha=${SHA_OK}`],
    ["쪼갠 단어(API)", `gh api -X PUT repos/${REPO}/pulls/${PR}/mer"ge" -f sha=${SHA_OK}`],
    ["쪼갠 단어(pr)", `gh pr mer"ge" ${PR} -R ${REPO} --match-head-commit ${SHA_OK}`],
    ["변수 치환 경로", `M=merge; gh api -X PUT repos/${REPO}/pulls/${PR}/$M -f sha=${SHA_OK}`],
    ["xargs 경유", `echo ${PR} | xargs gh pr merge -R ${REPO} --rebase`],
    ["메서드 변수", `X=PUT; gh api -X $X ${api} -f sha=${SHA_OK}`],
  ];
  const results = bypass.map(([name, cmd]) => {
    clearReceipts();
    const out = hook(cmd);
    return { name, ok: out?.hookSpecificOutput?.permissionDecision === "deny" };
  });
  const failed = results.filter((r) => !r.ok).map((r) => r.name);
  for (const r of results) console.log(`${r.ok ? "ok  " : "FAIL"} - 우회 차단: ${r.name}`);
  assert.deepEqual(failed, [], `우회 형태가 통과됨: ${failed.join(", ")}`);
  n++;
  console.log(`ok - 우회 형태 ${bypass.length}가지가 모두 영수증 없이 차단된다`);
}
{
  // 영수증이 맞으면 정상 형태(환경변수 접두사 포함)는 통과해야 한다.
  clearReceipts(); putReceipt();
  assert.equal(hook(`GH_TOKEN=x gh api -X PUT repos/${REPO}/pulls/${PR}/merge -f merge_method=rebase -f sha=${SHA}`), null);
  assert.equal(hook(`GH_REPO=${REPO} gh pr merge ${PR} --rebase --match-head-commit ${SHA}`), null);
  assert.equal(hook(`bash -c "gh api -X PUT repos/${REPO}/pulls/${PR}/merge -f merge_method=rebase -f sha=${SHA}"`), null);
  n++;
  console.log("ok - 정상 형태(접두사·bash -c 포함)는 영수증이 맞으면 통과한다");
}
{
  // 오탐 방지: 병합이 아닌 gh 호출은 막지 않는다.
  clearReceipts();
  assert.equal(hook(`gh api repos/${REPO}/pulls/${PR}`), null);
  assert.equal(hook(`gh api -X PUT repos/${REPO}/issues/${PR}/labels -f labels=x`), null);
  assert.equal(hook(`gh pr view ${PR} --json state`), null);
  assert.equal(hook(`gh pr list`), null);
  n++;
  console.log("ok - 병합이 아닌 gh 호출(조회·라벨 PUT·pr view)은 막지 않는다");
}
{
  // F2: 저장소 이름에 . 또는 .. 이 들어오면 검증·기록 모두 거부한다.
  clearReceipts();
  const r = verifyReviewReceipt({ repo: "../..", pr: PR, sha: SHA, env, root: ROOT });
  assert.equal(r.ok, false);
  assert.equal(r.stopped_reason, "review_receipt_invalid");
  assert.throws(() => receiptFilePath(ROOT, "../..", PR));
  assert.throws(() => receiptFilePath(ROOT, "a/..", PR));
  const cli = spawnSync(process.execPath, [CLI, "record", "--repo", "../..", "--pr", String(PR), "--sha", SHA, "--verdict", "MERGE_READY", "--grade", "gate",
    "--reviewer-model", "opus", "--reviewer-effort", "medium", "--round", "1", "--blocker", "0", "--major", "0", "--minor", "0", "--reviewer-id", "r", "--writer-id", "w"],
  { encoding: "utf8", env });
  assert.notEqual(cli.status, 0);
  assert.equal(existsSync(join(stateHome, "review-receipts", "..", "..", "pr-7.json")), false);
  n++;
  console.log("ok - 저장소 이름 ../.. 은 검증·기록 모두 거부하고 저장소 밖에 쓰지 않는다");
}

// ---- 2c. 허용 목록 방식 회귀(RPL-366 N1·N2·N3·N4) ----
{
  const api = `repos/${REPO}/pulls/${PR}/merge`;
  const mustDeny = [
    ["N1 정식 형태 {owner}/{repo}, 해석 불가", `gh api -X PUT repos/{owner}/{repo}/pulls/${PR}/merge -f merge_method=rebase -f sha=${SHA}`],
    ["N2 하위 명령 변수", `X=merge; gh pr $X ${PR} -R ${REPO} --rebase`],
    ["N2 하위 명령 치환 $()", `gh pr $(echo merge) ${PR} -R ${REPO}`],
    ["N2 하위 명령 백틱", "gh pr `echo merge` " + PR + " -R " + REPO],
    ["N2 명령 이름 변수", `G=gh; P=pr; $G $P merge ${PR} -R ${REPO}`],
    ["N2 하위 명령 앞 플래그 -R", `gh pr -R ${REPO} merge ${PR}`],
    ["N2 하위 명령 앞 플래그 --repo=", `gh pr --repo=${REPO} merge ${PR}`],
    ["N2 메서드 -X=PUT", `gh api -X=PUT ${api} -f sha=${SHA}`],
    ["N2 xargs 후행 래퍼", `echo merge ${PR} -R ${REPO} | xargs gh pr`],
    ["N2 alias 설정", `gh alias set mm "pr merge"`],
    ["N2 alias 실행", `gh mm ${PR} -R ${REPO}`],
    ["N2 --input 본문으로 우회", `echo '{"merge_method":"rebase"}' | gh api -X PUT ${api} -f sha=${SHA} --input -`],
    ["우회 env 접두사", `GH_TOKEN=x gh api -X PUT ${api} -f sha=${SHA}`],
    ["우회 bash -c 큰따옴표", `bash -c "gh api -X PUT ${api} -f sha=${SHA}"`],
    ["우회 줄 이어쓰기", `gh api -X PUT \\\n${api} -f sha=${SHA}`],
    ["우회 쿼리 문자열", `gh api -X PUT 'repos/${REPO}/pulls/${PR}/merge?x=1' -f sha=${SHA}`],
    ["우회 쪼갠 단어", `gh pr mer"ge" ${PR} -R ${REPO} --match-head-commit ${SHA}`],
    ["우회 xargs", `echo ${PR} | xargs gh pr merge -R ${REPO} --rebase`],
    ["N3 저장소 ../x", `gh pr merge ${PR} -R ../x --match-head-commit ${SHA}`],
  ];
  const mustPassNoReceipt = [
    ["N4 grep 따옴표 텍스트", `grep -rn "pr merge" docs/`],
    ["N4 rg 따옴표 텍스트", `rg "gh pr merge" skills/`],
    ["N4 git commit 메시지", `git commit -m "docs: gh pr merge 사용법 정리"`],
    ["회귀 GET 조회", `gh api repos/${REPO}/pulls/${PR}`],
    ["회귀 GET 병합 상태 조회", `gh api repos/${REPO}/pulls/${PR}/merge`],
    ["회귀 라벨 PUT", `gh api -X PUT repos/${REPO}/issues/${PR}/labels -f labels=x`],
    ["회귀 pr view", `gh pr view ${PR} --json state`],
    ["회귀 pr list", `gh pr list`],
    ["회귀 변수 명령(병합 신호 없음)", `$CC build`],
  ];
  const mustPassWithReceipt = [
    ["정상 API 병합(env 접두사)", `GH_TOKEN=x gh api -X PUT ${api} -f merge_method=rebase -f sha=${SHA}`],
    ["정상 pr merge(GH_REPO)", `GH_REPO=${REPO} gh pr merge ${PR} --rebase --match-head-commit ${SHA}`],
    ["정상 {owner}/{repo} 해석(GH_REPO)", `GH_REPO=${REPO} gh api -X PUT repos/{owner}/{repo}/pulls/${PR}/merge -f merge_method=rebase -f sha=${SHA}`],
  ];
  const cases = [
    ...mustDeny.map(([name, cmd]) => ({ name, cmd, expect: "deny", receipt: false })),
    ...mustPassNoReceipt.map(([name, cmd]) => ({ name, cmd, expect: "pass", receipt: false })),
    ...mustPassWithReceipt.map(([name, cmd]) => ({ name, cmd, expect: "pass", receipt: true })),
    { name: "N2 --input 있는 병합은 영수증이 맞아도 차단", cmd: `gh api -X PUT ${api} -f sha=${SHA} --input -`, expect: "deny", receipt: true },
  ];
  const results = cases.map((c) => {
    clearReceipts();
    if (c.receipt) putReceipt();
    const out = hook(c.cmd);
    const got = out?.hookSpecificOutput?.permissionDecision === "deny" ? "deny" : "pass";
    return { ...c, got, ok: got === c.expect };
  });
  for (const r of results) console.log(`${r.ok ? "ok  " : "FAIL"} - ${r.name} (기대 ${r.expect}, 실제 ${r.got})`);
  const failed = results.filter((r) => !r.ok).map((r) => r.name);
  assert.deepEqual(failed, [], `기대와 다른 결과: ${failed.join(", ")}`);
  n++;
  console.log(`ok - 허용 목록 회귀 ${cases.length}건 전부 기대대로 판정`);
}
{
  // N3: owner/repo 부분에 ../ 가 들어가도 저장소로 인정하지 않는다.
  assert.equal(isValidRepo("../x"), false);
  assert.equal(isValidRepo("x/../y"), false);
  assert.equal(isValidRepo("ranikun-labs/oh-my-ai"), true);
  n++;
  console.log("ok - N3: ../x 형태 저장소 이름을 거부한다");
}

// ---- 2d. 깜빡 방지 범위(RPL-366 Owner 결정): 2단계 문자 기준 fail-closed ----
{
  const std = `${REPO} ${PR} --match-head-commit ${SHA}`;
  const mustDeny = [
    ["R3 함수 래퍼", `f(){ gh pr merge ${PR} -R ${REPO} --match-head-commit ${SHA}; }; f`],
    ["R3 중괄호 묶음", `{ gh pr merge ${PR} -R ${REPO} --match-head-commit ${SHA}; }`],
    ["R3 리다이렉션 앞", `>/dev/null gh pr merge ${PR} -R ${REPO} --match-head-commit ${SHA}`],
    ["R3 글롭 절대경로", `/usr/bin/g[h] pr merge ${PR} -R ${REPO} --match-head-commit ${SHA}`],
    ["R3 파이프로 셸 실행", `echo 'gh pr merge ${PR} -R ${REPO} --match-head-commit ${SHA}' | sh`],
    ["R3 env -u 래퍼", `env -u X gh pr merge ${PR} -R ${REPO} --match-head-commit ${SHA}`],
    ["R3 timeout 옵션 래퍼", `timeout -s 9 5 gh pr merge ${PR} -R ${REPO} --match-head-commit ${SHA}`],
    ["R3 bash -c 치환 인자", `bash -c "$(echo gh pr merge ${PR} -R ${REPO} --match-head-commit ${SHA})"`],
    ["R3 따옴표 없는 gh 텍스트(echo)", `echo gh pr merge ${PR} -R ${REPO} --match-head-commit ${SHA}`],
    ["허용 목록 밖 gh 명령(병합 텍스트 포함)", `gh pr edit ${PR} -R ${REPO} --title "fix merge"`],
    ["2단계 오탐 허용 사례 기록: gh가 아닌 명령에 gh 단어와 merge 텍스트", `ls gh; git merge origin/master`],
  ];
  // F1: 영수증 있는 표준 병합이 하나 섞여도 미검수 병합은 통과하면 안 된다(PR 7만 영수증 있음).
  const mixed = [
    ["F1 표준 병합 뒤 for 루프 병합", `gh pr merge ${PR} -R ${REPO} --match-head-commit ${SHA} --rebase; for p in 8 9; do gh pr merge $p -R ${REPO} --rebase; done`],
    ["F1 표준 병합 뒤 if 블록 병합", `gh pr merge ${PR} -R ${REPO} --match-head-commit ${SHA} --rebase && if true; then gh pr merge 8 -R ${REPO} --rebase; fi`],
    ["F1 표준 병합 뒤 sudo -n 병합", `gh pr merge ${PR} -R ${REPO} --match-head-commit ${SHA} --rebase && sudo -n gh pr merge 8 -R ${REPO} --rebase`],
    ["F1 표준 병합 뒤 watch 병합", `gh pr merge ${PR} -R ${REPO} --match-head-commit ${SHA} --rebase; watch -n1 gh pr merge 8 -R ${REPO}`],
  ];
  const mustPass = [
    ["정상 경로: gh 무관 명령의 따옴표 텍스트", `grep -rn "gh pr merge" docs/`],
    ["정상 경로: 따옴표 안 gh 텍스트(rg)", `rg "gh pr merge" skills/`],
    ["정상 경로: 허용 목록 읽기(pr view)", `gh pr view ${PR} -R ${REPO}`],
    ["정상 경로: 허용 목록 읽기(mergeable 필드, 허용 목록 판정)", `gh pr view ${PR} -R ${REPO} --json mergeable`],
    ["정상 경로: gh 무관 명령", `git status --short`],
  ];
  const results = [
    ...mustDeny.map(([name, cmd]) => ({ name, cmd, expect: "deny", receipt: false })),
    ...mixed.map(([name, cmd]) => ({ name, cmd, expect: "deny", receipt: true })),
    ...mustPass.map(([name, cmd]) => ({ name, cmd, expect: "pass", receipt: false })),
  ].map((c) => {
    clearReceipts();
    if (c.receipt) putReceipt();
    const out = hook(c.cmd);
    const got = out?.hookSpecificOutput?.permissionDecision === "deny" ? "deny" : "pass";
    return { ...c, got, ok: got === c.expect };
  });
  for (const r of results) console.log(`${r.ok ? "ok  " : "FAIL"} - ${r.name} (기대 ${r.expect}, 실제 ${r.got})`);
  const failed = results.filter((r) => !r.ok).map((r) => r.name);
  assert.deepEqual(failed, [], `기대와 다른 결과: ${failed.join(", ")}`);
  n++;
  console.log(`ok - 2단계 문자 기준 ${results.length}건 전부 기대대로 판정`);
}

// ---- 3. 디스패처 연결(실제 CLI 경로) ----
const runHook = (command) => spawnSync(process.execPath, [HOOK, "hook", "claude", "PreToolUse"], {
  input: JSON.stringify({ tool_name: "Bash", tool_input: { command }, cwd: "/tmp" }),
  encoding: "utf8",
  env,
  timeout: 20000,
});
{
  clearReceipts();
  const r = runHook(apiMerge(SHA));
  assert.equal(r.status, 0);
  const out = JSON.parse(r.stdout.trim().split("\n").pop());
  assert.equal(out.hookSpecificOutput.permissionDecision, "deny");
  n++;
  console.log("ok - 디스패처(oh-my-ai hook claude PreToolUse)가 영수증 없는 병합을 deny 로 응답한다");
}

// ---- 4. pr-finish 연결: 영수증이 없으면 병합 API를 부르지 않는다 ----
function fakeGh() {
  const calls = [];
  const gh = (args) => {
    calls.push(args);
    if (args[1] === "-X") return JSON.stringify({ merged: true, sha: MERGE_SHA });
    // RPL-526 M-02: 병합 사실(PR 상세·파일·비교·main 끝)도 주입한다. 변경 파일은 문서 하나(보호 대상 아님).
    if (args[0].endsWith("/files")) return "docs/context/x.md\t\n";
    if (args[0].includes("/git/ref/heads/main")) return "d".repeat(40) + "\n";
    if (args[0].includes("/compare/")) return "ahead\n";
    const path = args[args.length - 1];
    if (path.endsWith(`/pulls/${PR}`)) return JSON.stringify({ state: "open", base: { ref: "master", sha: "3".repeat(40), repo: { full_name: REPO } }, head: { sha: SHA, ref: "feat", repo: { full_name: REPO } }, mergeable: true, mergeable_state: "clean", changed_files: 1, user: { login: "ai-writer" }, title: "fix" });
    if (path.includes("/check-runs")) return JSON.stringify({ total_count: 1, check_runs: [{ name: "ci", status: "completed", conclusion: "success" }] });
    if (path.endsWith("/status")) return JSON.stringify({ statuses: [] });
    throw new Error(`unexpected ${args.join(" ")}`);
  };
  return { gh, calls, sleep: async () => {} };
}
const prOpts = { repo: REPO, pr: PR, sha: SHA, timeoutMin: 1, intervalSec: 30, dryRun: false };
const mergeCalls = (f) => f.calls.filter((c) => c[1] === "-X");
// RPL-526 M-02: 검증기는 PR 사실을 실제 gh 로 읽는다. 테스트는 실제 검증기에 같은 PR 의 고정 사실(문서만 변경, 작성자 있음)을 주입한다.
const finishWithFacts = (opts, f) => finishPr(opts, {
  ...f,
  env,
  verifyReceipt: (o) => verifyReviewReceipt({ ...o, prFacts: () => ({ headSha: SHA, baseRef: "master", baseSha: "3".repeat(40), files: ["docs/context/x.md"], prAuthor: "ai-writer" }) }),
});

{
  clearReceipts();
  const f = fakeGh();
  const r = await finishWithFacts(prOpts, f);
  assert.equal(r.merged, false);
  assert.equal(r.stopped_reason, "review_receipt_missing");
  assert.equal(mergeCalls(f).length, 0, "검수 기록이 없으면 병합 API를 호출하지 않아야 한다");
  assert.equal(exitCodeFor(r), EXIT.review_receipt_missing);
  n++;
  console.log("ok - pr-finish: 영수증이 없으면 병합 API를 호출하지 않고 review_receipt_missing 으로 멈춘다");
}
{
  clearReceipts(); putReceipt({ head_sha: OTHER });
  const f = fakeGh();
  const r = await finishWithFacts(prOpts, f);
  assert.equal(r.stopped_reason, "review_receipt_mismatch");
  assert.equal(mergeCalls(f).length, 0);
  n++;
  console.log("ok - pr-finish: 영수증 HEAD가 다르면 병합하지 않는다");
}
{
  clearReceipts(); putReceipt();
  const f = fakeGh();
  const r = await finishWithFacts(prOpts, f);
  assert.equal(r.merged, true);
  assert.equal(mergeCalls(f).length, 1);
  n++;
  console.log("ok - pr-finish: 영수증이 맞으면 기존 경로대로 병합한다");
}

// ---- 5. CLI 왕복: nonce 발급 → record → (검수 실행 transcript) → bind → verify (RPL-401) ----
{
  clearReceipts();
  const base = ["--repo", REPO, "--pr", String(PR), "--sha", SHA];
  const nonceRun = spawnSync(process.execPath, [CLI, "nonce", ...base, "--round", "1"], { encoding: "utf8", env });
  assert.equal(nonceRun.status, 0, nonceRun.stderr);
  const NONCE = nonceRun.stdout.trim();
  const rec = spawnSync(process.execPath, [CLI, "record", ...base, "--verdict", "MERGE_READY", "--grade", "gate",
    "--reviewer-model", "opus", "--reviewer-effort", "medium", "--reviewer-effort-effective", "medium", "--round", "1",
    "--blocker", "0", "--major", "0", "--minor", "0", "--reviewer-id", NONCE, "--writer-id", "w1"],
  { encoding: "utf8", env });
  assert.equal(rec.status, 0, rec.stderr);
  assert.match(rec.stdout, /Main bind 전/, "RPL-401: 결합 전 record 는 병합 불가 예상을 알려야 한다");
  const preBind = spawnSync(process.execPath, [CLI, "verify", ...base], { encoding: "utf8", env });
  assert.notEqual(preBind.status, 0, "RPL-401: bind 전 verify 는 거부해야 한다");
  assert.match(preBind.stdout, /결합 기록이 없습니다/, preBind.stdout);
  const recorded = JSON.parse(readFileSync(receiptFilePath(ROOT, REPO, PR), "utf8"));
  const agentId = writeAgentTranscripts(recorded, { root: ROOT });
  const bind = spawnSync(process.execPath, [CLI, "bind", ...base, "--nonce", NONCE, "--agent-id", agentId], { encoding: "utf8", env });
  assert.equal(bind.status, 0, bind.stderr + bind.stdout);
  const bindAgain = spawnSync(process.execPath, [CLI, "bind", ...base, "--nonce", NONCE, "--agent-id", agentId], { encoding: "utf8", env });
  assert.equal(bindAgain.status, 0, "RPL-401: 같은 내용 재bind 는 멱등이어야 한다");
  const ver = spawnSync(process.execPath, [CLI, "verify", ...base], { encoding: "utf8", env });
  assert.equal(ver.status, 0, ver.stdout + ver.stderr);
  const bad = spawnSync(process.execPath, [CLI, "verify", "--repo", REPO, "--pr", String(PR), "--sha", OTHER], { encoding: "utf8", env });
  assert.equal(bad.status, 1);
  assert.match(bad.stdout, /review_receipt_mismatch/);
  const usage = spawnSync(process.execPath, [CLI, "verify", "--repo", "x"], { encoding: "utf8", env });
  assert.equal(usage.status, 2);
  n++;
  console.log("ok - CLI record 후 verify 통과, 다른 SHA는 거부(종료 1), 잘못된 인자는 종료 2");
}

// ---- 5b. RPL-556: bind 가 검수자 transcript 의 record 명령을 읽을 때 후행 셸 명령(; echo exit=$?)을 값에 섞지 않는다 ----
{
  const projectsRoot = join(fixtureClaudeConfigDir(ROOT), "projects");
  // 영수증 1건과 검수 실행 transcript 를 만든 뒤 transcript 줄만 바꾸고 bind 를 호출한다. 성공이면 null, 거부면 사유를 돌려준다.
  const bindOutcome = ({ writerId = "w2", editLines = (l) => l } = {}) => {
    clearReceipts();
    const nonce = makeReviewerNonce({ pr: PR, sha: SHA, round: 1 });
    const rec = good({ reviewer_id: nonce, writer_id: writerId });
    writeReviewReceipt(rec, { root: ROOT });
    const agentId = writeAgentTranscripts(rec, { root: ROOT });
    const [hit] = findSubagentFiles(projectsRoot, agentId);
    const file = join(projectsRoot, hit.projectDir, "subagents", `agent-${agentId}.jsonl`);
    const lines = editLines(readFileSync(file, "utf8").split("\n").filter((x) => x !== "").map((x) => JSON.parse(x)));
    writeFileSync(file, lines.map((l) => `${JSON.stringify(l)}\n`).join(""));
    try {
      bindClaudeReviewer({ root: ROOT, projectsRoot, repo: REPO, pr: PR, sha: SHA, nonce, agentId, receipt: rec });
      return null;
    } catch (e) {
      return e.message;
    }
  };
  // lines[1] 은 record 명령이 든 검수자 assistant 줄이다(writeAgentTranscripts 구조).
  const withRecordCommand = (fn) => (lines) => lines.map((l, i) => (i === 1
    ? { ...l, message: { ...l.message, content: [{ ...l.message.content[0], input: { command: fn(l.message.content[0].input.command) } }] } }
    : l));
  // 결과 줄(lines[2])의 출력 본문을 바꾸고, 명령과 함께 적용한다.
  const withResultText = (text) => (lines) => lines.map((l, i) => (i === 2
    ? { ...l, message: { ...l.message, content: [{ ...l.message.content[0], content: text }] } }
    : l));
  const both = (f, g) => (lines) => g(f(lines));
  const failures556 = [];
  const check556 = (name, fn) => {
    try {
      fn();
      n++;
      console.log(`ok - ${name}`);
    } catch (e) {
      failures556.push(name);
      console.log(`FAIL - ${name}: ${e.message.split("\n")[0]}`);
    }
  };
  check556("RPL-556: record 뒤 `; echo exit=$?` 가 붙어도 영수증과 결합된다(후행 명령은 값에 섞이지 않는다)", () => {
    // 실제 `; echo exit=$?` 는 마지막 줄에 exit=N 을 찍으므로 출력도 그렇게 맞춘다(4차: 허용 꼬리는 exit=0 줄을 요구).
    const msg = bindOutcome({ editLines: both(withRecordCommand((c) => `${c}; echo exit=$?`), withResultText("기록 완료: x/pr-7.json\nexit=0")) });
    assert.equal(msg, null, `결합이 거부되었다: ${msg}`);
  });
  check556("RPL-556 음성: 따옴표 밖 구분자로 다른 Writer 값을 끼워 넣으면 통과하지 않는다", () => {
    // 영수증은 w2, 명령은 앞부분 w1 과 뒷부분 w2 를 담는다. 앞의 w1 을 읽으면 거부되어야 한다.
    const msg = bindOutcome({ writerId: "w2", editLines: withRecordCommand((c) => c.replace("--writer-id w2", "--writer-id w1; --writer-id w2")) });
    assert.notEqual(msg, null, "구분자로 Writer 를 바꿔치기한 명령이 통과했다");
    assert.match(msg, /record 인자/);
  });
  check556("RPL-556 음성: 한 명령 안에 record 가 2회 있으면 거부한다(구분자 뒤 두 번째 기록 포함)", () => {
    const msg = bindOutcome({ editLines: withRecordCommand((c) => `${c}; ${c}`) });
    assert.notEqual(msg, null);
    assert.match(msg, /2회/);
  });
  check556("RPL-556 유지: 따옴표 안의 구분자 문자는 명령을 자르지 않는다", () => {
    const msg = bindOutcome({ editLines: withRecordCommand((c) => `${c} --note "a;b"`) });
    assert.equal(msg, null, `따옴표 안 구분자 때문에 거부되었다: ${msg}`);
  });
  check556("RPL-556 유지: 검수 지시문에 양식 라벨이 없으면 bind 를 거부한다", () => {
    const msg = bindOutcome({ editLines: (lines) => lines.map((l, i) => (i === 0 ? { ...l, message: { ...l.message, content: "검수해 주세요" } } : l)) });
    assert.match(msg ?? "", /검수 지시문/);
  });
  check556("RPL-556 유지: record 호출이 2회(별도 줄)면 bind 를 거부한다", () => {
    const msg = bindOutcome({ editLines: (lines) => [...lines, lines[1]] });
    assert.match(msg ?? "", /record 호출이 2회/);
  });
  check556("RPL-556 R2 정상: record 성공 뒤 `; echo exit=$?` 출력이 붙어도 첫 줄이 성공 문구면 결합된다", () => {
    const msg = bindOutcome({ editLines: both(withRecordCommand((c) => `${c}; echo exit=$?`), withResultText("기록 완료: x/pr-7.json\nexit=0")) });
    assert.equal(msg, null, `정상 결합이 거부되었다: ${msg}`);
  });
  check556("RPL-556 R2 음성 변형: record 실패 출력(stderr) 뒤 후행 echo 가 성공 문구를 찍으면 거부한다", () => {
    const msg = bindOutcome({ editLines: both(withRecordCommand((c) => `${c}; echo "기록 완료: forged"`), withResultText("record 실패: 인자 오류\n기록 완료: forged")) });
    assert.notEqual(msg, null, "실패한 record 뒤 echo 의 성공 문구가 통과했다(거짓 성공)");
  });
  check556("RPL-556 R2 음성: record 가 출력 없이 실패하고 후행 echo 만 성공 문구를 찍으면 꼬리 검사로 거부한다", () => {
    const msg = bindOutcome({ editLines: both(withRecordCommand((c) => `${c}; echo "기록 완료: forged"`), withResultText("기록 완료: forged")) });
    assert.match(msg ?? "", /후행 명령/);
  });
  check556("RPL-556 R2 음성: 성공 문구를 따옴표로 쪼갠 후행 echo 도 거부한다", () => {
    const msg = bindOutcome({ editLines: both(withRecordCommand((c) => `${c}; echo 기록" "완료:`), withResultText("기록 완료:")) });
    assert.match(msg ?? "", /후행 명령/);
  });
  // 3차(Owner 지시): 성공 근거는 저장된 영수증과 인자의 일치다. 후행 echo 출력은 근거가 아니다.
  // 실제 bind CLI 로 결합한다. receiptWriter 가 null 이면 영수증 파일을 쓰지 않는다(record 가 실패한 상황).
  const editSubagentFile = (agentId, edit) => {
    const [hit] = findSubagentFiles(projectsRoot, agentId);
    const file = join(projectsRoot, hit.projectDir, "subagents", `agent-${agentId}.jsonl`);
    const lines = edit(readFileSync(file, "utf8").split("\n").filter((x) => x !== "").map((x) => JSON.parse(x)));
    writeFileSync(file, lines.map((l) => `${JSON.stringify(l)}\n`).join(""));
  };
  const cliBind = ({ receiptWriter, edit }) => {
    clearReceipts();
    const nonce = makeReviewerNonce({ pr: PR, sha: SHA, round: 1 });
    if (receiptWriter !== null) writeReviewReceipt(good({ reviewer_id: nonce, writer_id: receiptWriter }), { root: ROOT });
    const agentId = writeAgentTranscripts(good({ reviewer_id: nonce, writer_id: "w2" }), { root: ROOT });
    editSubagentFile(agentId, edit);
    return spawnSync(process.execPath, [CLI, "bind", "--repo", REPO, "--pr", String(PR), "--sha", SHA, "--nonce", nonce, "--agent-id", agentId], { encoding: "utf8", env });
  };
  check556("RPL-556 위조(a): record 가 실패해 영수증이 없으면, 뒤의 echo 가 성공 문구를 찍어도 bind 가 거부한다", () => {
    const r = cliBind({ receiptWriter: null, edit: both(withRecordCommand((c) => `${c}; echo "기록 완료: forged"`), withResultText("기록 완료: forged")) });
    assert.equal(r.status, 2, r.stdout + r.stderr);
    assert.match(r.stderr, /영수증이 0건/);
  });
  check556("RPL-556 위조(b): 후행 echo 가 성공 문구를 찍어도 영수증 값이 인자와 다르면 bind 가 거부한다", () => {
    const r = cliBind({ receiptWriter: "w1", edit: both(withRecordCommand((c) => `${c}; echo exit=$?`), withResultText("기록 완료: forged\nexit=0")) });
    assert.equal(r.status, 2, r.stdout + r.stderr);
    assert.match(r.stderr, /bind 실패/);
  });
  check556("RPL-556 정상(c): record 성공 뒤 `; echo exit=$?` 와 일치하는 영수증이면 결합된다", () => {
    const r = cliBind({ receiptWriter: "w2", edit: both(withRecordCommand((c) => `${c}; echo exit=$?`), withResultText("기록 완료: x/pr-7.json\nexit=0")) });
    assert.equal(r.status, 0, r.stdout + r.stderr);
  });
  check556("RPL-556 정상(c2): 성공 뒤 후행 명령이 있을 때 stderr 경고가 먼저 와도(첫 줄이 성공 문구가 아니어도) 영수증이 맞으면 결합된다", () => {
    const r = cliBind({ receiptWriter: "w2", edit: both(withRecordCommand((c) => `${c}; echo exit=$?`), withResultText("경고: 테스트용 stderr 줄\n기록 완료: x/pr-7.json\nexit=0")) });
    assert.equal(r.status, 0, r.stdout + r.stderr);
  });
  check556("RPL-556 정상(d): 단독 record 가 종료 0 이고 영수증이 맞으면 결합된다", () => {
    const r = cliBind({ receiptWriter: "w2", edit: withResultText("기록 완료: x/pr-7.json") });
    assert.equal(r.status, 0, r.stdout + r.stderr);
  });
  // 4차(검수 MAJOR): 꼬리는 허용 형태 하나만 인정하고, 정상 꼬리의 출력 마지막 줄이 exit=0 이어야 한다.
  check556("RPL-556 (e) 꼬리 `; echo exit=$?` 에서 출력이 exit=1 이면 영수증이 맞아도 거부한다(record 실패)", () => {
    const r = cliBind({ receiptWriter: "w2", edit: both(withRecordCommand((c) => `${c}; echo exit=$?`), withResultText("record 실패: 저장 전 오류\nexit=1")) });
    assert.equal(r.status, 2, r.stdout + r.stderr);
    assert.match(r.stderr, /exit=0/);
  });
  check556("RPL-556 (f) 허용 외 꼬리(`; true`)는 영수증이 맞아도 거부한다", () => {
    const r = cliBind({ receiptWriter: "w2", edit: both(withRecordCommand((c) => `${c}; true`), withResultText("기록 완료: x/pr-7.json")) });
    assert.equal(r.status, 2, r.stdout + r.stderr);
    assert.match(r.stderr, /후행 명령/);
  });
  check556("RPL-556 (g) 꼬리 `; echo exit=$?` 에서 마지막 줄이 exit=0x 이면 거부한다", () => {
    const r = cliBind({ receiptWriter: "w2", edit: both(withRecordCommand((c) => `${c}; echo exit=$?`), withResultText("기록 완료: x/pr-7.json\nexit=0x")) });
    assert.equal(r.status, 2, r.stdout + r.stderr);
  });
  check556("RPL-556 (g2) 꼬리 `; echo exit=$?` 에서 exit=0 뒤에 다른 줄이 오면 거부한다", () => {
    const r = cliBind({ receiptWriter: "w2", edit: both(withRecordCommand((c) => `${c}; echo exit=$?`), withResultText("기록 완료: x/pr-7.json\nexit=0\n추가 줄")) });
    assert.equal(r.status, 2, r.stdout + r.stderr);
  });
  assert.deepEqual(failures556, [], "RPL-556: 실패한 케이스가 있다");
}

// 정책 파일이 실제로 읽히고 legacy(DEC-077) 등급 기준이 Owner 확정 표와 같은지 고정한다.
{
  const policy = JSON.parse(readFileSync(DEFAULT_POLICY_PATH, "utf8"));
  assert.equal(policy.legacy.grades.low.min_model, "sonnet");
  assert.equal(policy.legacy.grades.standard.min_model, "opus");
  assert.equal(policy.legacy.grades.standard.min_effort, "low");
  assert.equal(policy.legacy.grades.gate.min_model, "opus");
  assert.equal(policy.legacy.grades.gate.min_effort, "medium");
  n++;
  console.log("ok - 정책 파일 legacy 등급 최소치가 Owner 확정 표와 같다");
}

// ---- 6. RPL-395 등급 판정(비공개 review_grades 우선, legacy 는 기존 그대로) ----
{
  const reasonOf2 = (r) => r.stopped_reason;
  // 허용 목록 조합이 등급과 맞으면 통과한다.
  clearReceipts(); putReceipt(codexGateBound());
  assert.equal(verifyIn(privEnv).ok, true, "codex 검수자 gate 검수 기록은 실행 결합이 있으면 비공개 정책에서 통과해야 한다");
  n++; console.log("ok - RPL-395: codex 검수자 gate는 실행 결합·성공 관측이 있으면 비공개 정책 fixture에서 통과한다");

  // RPL-401 MAJOR-2: 같은 조합이라도 실행 결합(codex_runner_binding)이 없으면 거부한다.
  clearReceipts(); putReceipt(codexGate());
  const codexUnbound = verifyIn(privEnv);
  assert.equal(codexUnbound.ok, false);
  assert.equal(codexUnbound.stopped_reason, "review_receipt_rejected");
  assert.match(codexUnbound.message, /Codex 실행 결합 없음/);
  n++; console.log("ok - RPL-401: codex 영수증에 실행 결합이 없으면 거부한다");

  // 같은 등급 다른 Provider 대체(claude prov-b-m2@high 는 gate 목록에 있다)는 하향이 아니므로 통과한다.
  clearReceipts(); putReceipt(good({ grade: "gate", reviewer_provider: "claude", reviewer_model: "prov-b-m2", reviewer_effort: "high" }));
  assert.equal(verifyIn(privEnv).ok, true);
  n++; console.log("ok - RPL-395: 같은 등급 다른 Provider 대체 검수자(claude)는 통과한다");

  // 하향 거부: standard 로만 허용된 조합(codex prov-a-m1@low)으로 gate 영수증을 내면 거부한다.
  clearReceipts(); putReceipt(codexGateBound({ reviewer_effort: "low" }));
  assert.equal(reasonOf2(verifyIn(privEnv)), "review_receipt_insufficient");
  n++; console.log("ok - RPL-395: 하위 등급으로만 허용된 검수자의 gate 영수증은 거부한다(하향 금지)");

  // 강도 오류: 목록에 없는 강도(max)는 거부한다.
  clearReceipts(); putReceipt(codexGateBound({ reviewer_effort: "max" }));
  assert.equal(reasonOf2(verifyIn(privEnv)), "review_receipt_insufficient");
  n++; console.log("ok - RPL-395: 허용 목록에 없는 강도는 거부한다");

  // 알 수 없는 모델은 거부한다.
  clearReceipts(); putReceipt(codexGateBound({ reviewer_model: "prov-z-m9" }));
  assert.equal(reasonOf2(verifyIn(privEnv)), "review_receipt_insufficient");
  n++; console.log("ok - RPL-395: 정책에 없는 모델은 거부한다");

  // 비활성 모델(prov-c-m3)도 목록에 없으므로 거부한다.
  clearReceipts(); putReceipt(good({ grade: "gate", reviewer_provider: "claude", reviewer_model: "prov-c-m3", reviewer_effort: "high" }));
  assert.equal(reasonOf2(verifyIn(privEnv)), "review_receipt_insufficient");
  n++; console.log("ok - RPL-395: 비활성 모델 조합은 거부한다");

  // HIGH 는 비공개 정책 없이는 거부한다(메시지 고정).
  clearReceipts(); putReceipt(good({ grade: "high", reviewer_model: "opus", reviewer_effort: "medium" }));
  const highNoPriv = verifyIn(env);
  assert.equal(highNoPriv.ok, false);
  assert.equal(highNoPriv.stopped_reason, "review_receipt_insufficient");
  assert.match(highNoPriv.message, /HIGH\/EXPERT 등급은 비공개 review_grades가 필요/);
  n++; console.log("ok - RPL-395: 비공개 정책이 없으면 HIGH 영수증을 거부한다(메시지 포함)");

  // EXPERT 도 같은 규칙이다.
  clearReceipts(); putReceipt(good({ grade: "expert", reviewer_provider: "codex", reviewer_model: "prov-a-m1", reviewer_effort: "xhigh" }));
  assert.equal(verifyIn(env).stopped_reason, "review_receipt_insufficient");
  n++; console.log("ok - RPL-395: 비공개 정책이 없으면 EXPERT 영수증도 거부한다");

  // HIGH 는 비공개 정책이 있으면 허용 목록대로 통과한다.
  clearReceipts(); putReceipt(codexGateBound({ grade: "high", reviewer_effort: "medium" }));
  assert.equal(verifyIn(privEnv).ok, true);
  n++; console.log("ok - RPL-395: 비공개 정책이 있으면 HIGH 허용 조합은 통과한다");

  // EXPERT 영수증을 gate 조합으로 내면 거부한다(상위 등급 승격 금지).
  clearReceipts(); putReceipt(codexGateBound({ grade: "expert" }));
  assert.equal(verifyIn(privEnv).stopped_reason, "review_receipt_insufficient");
  n++; console.log("ok - RPL-395: gate 조합으로 expert 영수증을 내면 거부한다");

  // legacy 경로는 Claude 검수만 판정한다(codex 는 비공개 정책이 필요).
  clearReceipts(); putReceipt(codexGate());
  const codexLegacy = verifyIn(env);
  assert.equal(codexLegacy.stopped_reason, "review_receipt_insufficient");
  assert.match(codexLegacy.message, /비공개 review_grades가 필요/);
  n++; console.log("ok - RPL-395: 비공개 정책 없이 codex 검수 영수증은 거부한다");

  // legacy 회귀: 비공개 정책이 없으면 기존 Claude 영수증 판정이 그대로다(gate opus medium 통과).
  clearReceipts(); putReceipt();
  assert.equal(verifyIn(env).ok, true);
  n++; console.log("ok - RPL-395: 비공개 정책 없음 + Claude gate 영수증은 기존 legacy 기준대로 통과한다");

  // 초안(DRAFT) 정책의 review_grades 는 실행 정책이 아니므로 legacy 로 판정한다(HIGH 는 여전히 거부).
  const draftEnv = privEnvWith(privPolicy({ status: "DRAFT-1", approved_by: undefined, approved_at: undefined }), "draft");
  clearReceipts(); putReceipt(codexGate());
  assert.equal(verifyIn(draftEnv).stopped_reason, "review_receipt_insufficient");
  n++; console.log("ok - RPL-395: DRAFT 정책의 review_grades는 실행 판정에 쓰지 않는다");

  // 깨진 비공개 정책(비활성 모델 참조)은 파일이 있는데 검증에 실패한 것이다. RPL-511: legacy 로 넘기지 않고 정책 문제로 차단한다(fail-closed).
  const brokenEnv = privEnvWith(privPolicy({ review_grades: { gate: [{ provider: "anthropic", model: "prov-c-m3", effort: "high" }] } }), "broken");
  clearReceipts(); putReceipt(codexGate({ grade: "high", reviewer_effort: "medium" }));
  assert.equal(verifyIn(brokenEnv).stopped_reason, "review_receipt_policy_invalid");
  n++; console.log("ok - RPL-395/RPL-511: 검증 실패한 비공개 정책 파일은 legacy 로 넘기지 않고 정책 문제로 차단한다");

  // 영수증 provider 필드 형식 검사: 허용되지 않은 값은 형식 오류로 거부한다.
  clearReceipts(); putRaw(codexGate({ reviewer_provider: "bogus" }));
  assert.equal(verifyIn(privEnv).stopped_reason, "review_receipt_invalid");
  n++; console.log("ok - RPL-395: reviewer_provider 가 codex|claude 가 아니면 형식 오류다");

  // 등급 값 검사: 다섯 등급 밖의 값은 형식 오류다.
  clearReceipts(); putRaw(good({ grade: "critical" }));
  assert.equal(verifyIn(privEnv).stopped_reason, "review_receipt_invalid");
  n++; console.log("ok - RPL-395: 알 수 없는 등급 이름은 형식 오류다");

  // CLI: --reviewer-provider 로 기록하면 provider 가 저장되고, 비공개 정책에서 통과한다.
  clearReceipts();
  const base = ["--repo", REPO, "--pr", String(PR), "--sha", SHA];
  const recCodex = spawnSync(process.execPath, [CLI, "record", ...base, "--verdict", "MERGE_READY", "--grade", "gate", "--reviewer-provider", "codex",
    "--reviewer-model", "prov-a-m1", "--reviewer-effort", "high", "--reviewer-effort-effective", "high", "--round", "1", "--blocker", "0", "--major", "0", "--minor", "0",
    "--reviewer-id", "r1", "--writer-id", "w1"], { encoding: "utf8", env: privEnv });
  assert.equal(recCodex.status, 0, recCodex.stderr + recCodex.stdout);
  assert.match(recCodex.stdout, /병합 검증 통과 가능/);
  const saved = JSON.parse(readFileSync(receiptFilePath(ROOT, REPO, PR), "utf8"));
  assert.equal(saved.reviewer_provider, "codex");
  n++; console.log("ok - RPL-395: CLI --reviewer-provider codex 기록이 저장되고 비공개 정책에서 통과한다");

  // CLI: provider 생략 시 claude 로 저장된다(하위 호환).
  clearReceipts();
  const recDefault = spawnSync(process.execPath, [CLI, "record", ...base, "--verdict", "MERGE_READY", "--grade", "gate",
    "--reviewer-model", "opus", "--reviewer-effort", "medium", "--round", "1", "--blocker", "0", "--major", "0", "--minor", "0",
    "--reviewer-id", "r1", "--writer-id", "w1"], { encoding: "utf8", env });
  assert.equal(recDefault.status, 0, recDefault.stderr);
  assert.equal(JSON.parse(readFileSync(receiptFilePath(ROOT, REPO, PR), "utf8")).reviewer_provider, "claude");
  n++; console.log("ok - RPL-395: CLI provider 생략 시 claude 로 저장된다");

  // CLI: 알 수 없는 provider 는 사용법 오류(종료 2)다.
  const badProv = spawnSync(process.execPath, [CLI, "record", ...base, "--verdict", "MERGE_READY", "--grade", "gate", "--reviewer-provider", "bogus",
    "--reviewer-model", "prov-a-m1", "--reviewer-effort", "high", "--round", "1", "--blocker", "0", "--major", "0", "--minor", "0",
    "--reviewer-id", "r1", "--writer-id", "w1"], { encoding: "utf8", env: privEnv });
  assert.equal(badProv.status, 2);
  n++; console.log("ok - RPL-395: CLI 알 수 없는 --reviewer-provider 는 종료 2");
  clearReceipts();
}

// ---- 8. RPL-395 Delta 영수증: 실제 임시 git 저장소(A → B → C)로 바뀐 파일 목록을 검사한다 ----
{
  clearReceipts();
  const repoDir = join(stateHome, "delta-repo");
  mkdirSync(join(repoDir, "docs"), { recursive: true });
  mkdirSync(join(repoDir, "scripts", "lib"), { recursive: true });
  const git = (...args) => execFileSync("git", ["-C", repoDir, "-c", "commit.gpgsign=false", "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  git("init", "-q");
  const commit = (rel, text, msg) => { mkdirSync(join(repoDir, rel, ".."), { recursive: true }); writeFileSync(join(repoDir, rel), text); git("add", "-A"); git("commit", "-q", "-m", msg); return git("rev-parse", "HEAD"); };
  const A = commit("docs/a.md", "a\n", "docs a");          // 기준 SHA: full 영수증이 있는 쪽
  const B = commit("docs/context/b.md", "b\n", "docs b");          // 경계 아님
  const C = commit("scripts/lib/review-receipt.mjs", "// changed\n", "guard change"); // 경계 경로 변경
  const nogit = join(stateHome, "nogit");
  mkdirSync(nogit, { recursive: true });
  const dverify = (sha, cwd = repoDir) => verifyReviewReceipt({ repo: REPO, pr: PR, sha, env, root: ROOT, cwd });
  const delta = (o) => good({ review_kind: "delta", base_sha: A, delta_grade: "low", reviewer_model: "sonnet", reviewer_effort: "low", reviewer_id: "reviewer-d", writer_id: "writer-b", ...o });

  // 1. 기준 full(gate) 이 있고 경계 밖만 바뀌었으면 delta low 는 통과한다.
  putReceipt(good({ head_sha: A, grade: "gate" }));
  putReceipt(delta({ head_sha: B }));
  assert.equal(dverify(B).ok, true, dverify(B).message);
  n++; console.log("ok - RPL-395 Delta: 기준 full 이 있고 경계 밖 변경이면 delta low 가 통과한다");

  // 2. 최신 영수증이 delta 로 덮여도 full 이력은 남는다.
  assert.equal(loadPrHistory(ROOT, REPO, PR).some((r) => r.head_sha === A), true);
  n++; console.log("ok - RPL-395 Delta: delta 기록이 기준 full 영수증 이력을 지우지 않는다");

  // 3. 경계 경로가 바뀌면 delta low 는 거부한다.
  putReceipt(delta({ head_sha: C }));
  const boundaryDeny = dverify(C);
  assert.equal(boundaryDeny.ok, false);
  assert.equal(boundaryDeny.stopped_reason, "review_receipt_insufficient");
  assert.match(boundaryDeny.message, /경계 경로/);
  n++; console.log("ok - RPL-395 Delta: 경계 경로(review-receipt.mjs)가 바뀌면 delta low 를 거부한다");

  // 4. 경계가 바뀐 delta 도 PR 등급(gate)으로 검수하면 통과한다.
  putReceipt(delta({ head_sha: C, delta_grade: "gate", reviewer_model: "claude-opus-4", reviewer_effort: "medium" }));
  assert.equal(dverify(C).ok, true, dverify(C).message);
  n++; console.log("ok - RPL-395 Delta: 경계가 바뀌면 PR 등급 delta 는 통과한다");

  // 5. 기준 full 영수증이 없으면 delta 를 거부한다(B 에는 full 이 없다).
  putReceipt(delta({ head_sha: C, base_sha: B }));
  assert.equal(dverify(C).stopped_reason, "review_receipt_insufficient");
  assert.match(dverify(C).message, /기준 full 검수 기록/);
  n++; console.log("ok - RPL-395 Delta: 기준 full 영수증이 없으면 delta 를 거부한다");

  // 6. 알 수 없는 base_sha 는 거부한다.
  putReceipt(delta({ head_sha: B, base_sha: "f".repeat(40) }));
  assert.equal(dverify(B).stopped_reason, "review_receipt_insufficient");
  n++; console.log("ok - RPL-395 Delta: 알 수 없는 base_sha 는 거부한다");

  // 7. git 을 쓸 수 없으면(변경 파일 확인 불가) delta low 를 낮추지 않는다(fail-closed).
  putReceipt(delta({ head_sha: B }));
  const noGit = dverify(B, nogit);
  assert.equal(noGit.stopped_reason, "review_receipt_insufficient");
  assert.match(noGit.message, /fail-closed/);
  n++; console.log("ok - RPL-395 Delta: 변경 파일을 확인할 수 없으면 delta 등급을 낮추지 않는다(fail-closed)");

  // 8. 기준 full 등급이 PR 등급보다 낮으면 거부한다.
  clearReceipts();
  putReceipt(good({ head_sha: A, grade: "standard", reviewer_model: "opus", reviewer_effort: "low" }));
  putReceipt(delta({ head_sha: B, grade: "gate" }));
  assert.equal(dverify(B).stopped_reason, "review_receipt_insufficient");
  n++; console.log("ok - RPL-395 Delta: 기준 full 등급이 PR 등급보다 낮으면 거부한다");

  // 9. delta 검수자가 delta 등급을 판정하지 못하면 거부한다(standard 는 opus 이상).
  clearReceipts();
  putReceipt(good({ head_sha: A, grade: "gate" }));
  putReceipt(delta({ head_sha: B, delta_grade: "standard" }));
  assert.equal(dverify(B).stopped_reason, "review_receipt_insufficient");
  n++; console.log("ok - RPL-395 Delta: delta 검수자가 delta 등급 기준에 못 미치면 거부한다");

  // 10. CLI: delta 기록은 --base-sha 와 --delta-grade 가 있어야 하고, 있으면 통과 가능으로 보고한다.
  clearReceipts();
  putReceipt(good({ head_sha: A, grade: "gate" }));
  // RPL-495: CLI 는 base 를 모르므로 UNKNOWN(미관측) 영수증을 통과시키지 않는다. 통과 경로를 보려면 강도를 관측값으로 준다.
  const cliBase = ["--repo", REPO, "--pr", String(PR), "--sha", B, "--verdict", "MERGE_READY", "--grade", "gate", "--reviewer-model", "sonnet", "--reviewer-effort", "low", "--reviewer-effort-effective", "low",
    "--round", "1", "--blocker", "0", "--major", "0", "--minor", "0", "--reviewer-id", "r1", "--writer-id", "w1"];
  const cliDelta = spawnSync(process.execPath, [CLI, "record", ...cliBase, "--review-kind", "delta", "--base-sha", A, "--delta-grade", "low"],
    { encoding: "utf8", env, cwd: repoDir });
  assert.equal(cliDelta.status, 0, cliDelta.stdout + cliDelta.stderr);
  assert.match(cliDelta.stdout, /병합 검증 통과 가능/);
  n++; console.log("ok - RPL-395 Delta: CLI --review-kind delta 기록이 기준 full 과 경계 판정을 거쳐 통과한다");

  // RPL-556: --base-sha 를 생략하면 사용법 오류가 아니라 이 PR의 최신 full 기준으로 자동 계산해 저장한다(기존 영수증은 읽기만 한다).
  const cliNoBase = spawnSync(process.execPath, [CLI, "record", ...cliBase, "--review-kind", "delta", "--delta-grade", "low"], { encoding: "utf8", env, cwd: repoDir });
  assert.equal(cliNoBase.status, 0, cliNoBase.stdout + cliNoBase.stderr);
  assert.equal(JSON.parse(readFileSync(receiptFilePath(ROOT, REPO, PR), "utf8")).base_sha, A);
  n++; console.log("ok - RPL-556: CLI delta 기록에서 --base-sha 를 생략하면 최신 full 의 SHA 를 자동 계산해 저장한다");

  // ---- 8c. RPL-556: delta 기준 SHA 자동 계산과 저장 전 사전 거부 ----
  // 저장된 영수증 파일 수를 센다. 사전 거부된 기록은 파일을 하나도 만들지 않아야 한다.
  const countJson = (dir) => (existsSync(dir)
    ? readdirSync(dir, { withFileTypes: true }).reduce((s, e) => s + (e.isDirectory() ? countJson(join(dir, e.name)) : (e.name.endsWith(".json") ? 1 : 0)), 0)
    : 0);
  const runDelta = (head, extra) => spawnSync(process.execPath, [CLI, "record", "--repo", REPO, "--pr", String(PR), "--sha", head, "--verdict", "MERGE_READY", "--grade", "gate",
    "--reviewer-model", "sonnet", "--reviewer-effort", "low", "--reviewer-effort-effective", "low", "--round", "1", "--blocker", "0", "--major", "0", "--minor", "0",
    "--reviewer-id", "r9", "--writer-id", "w9", "--review-kind", "delta", "--delta-grade", "low", ...extra], { encoding: "utf8", env, cwd: repoDir });

  // 8c-1. 자동 계산 성공: 최신 full(A) 이 기준이 된다.
  clearReceipts();
  putReceipt(good({ head_sha: A, grade: "gate" }));
  const autoOk = runDelta(B, []);
  assert.equal(autoOk.status, 0, autoOk.stdout + autoOk.stderr);
  assert.equal(JSON.parse(readFileSync(receiptFilePath(ROOT, REPO, PR), "utf8")).base_sha, A);
  n++; console.log("ok - RPL-556: 자동 계산 base 가 최신 full 과 같으면 delta 를 저장한다");

  // 8c-2. 잘못된 명시 base(기록 없는 C): 저장 0건, 종료 1. 이전 구현은 저장한 뒤 verify 에서만 거부했다(FAIL→PASS).
  clearReceipts();
  putReceipt(good({ head_sha: A, grade: "gate" }));
  const beforeWrong = countJson(ROOT);
  const wrongBase = runDelta(B, ["--base-sha", C]);
  assert.equal(wrongBase.status, 1, wrongBase.stdout + wrongBase.stderr);
  assert.match(wrongBase.stderr, /저장하지 않았습니다/);
  assert.equal(countJson(ROOT), beforeWrong, "잘못된 base 기록은 파일을 하나도 남기지 않아야 한다");
  n++; console.log("ok - RPL-556: 잘못된 명시 --base-sha 는 저장하지 않고 종료 1 로 거부한다(저장 0건)");

  // 8c-3. 기록 없음: 자동 계산할 근거가 없으면 거부하고 파일을 남기지 않는다(fail-closed).
  clearReceipts();
  const beforeNone = countJson(ROOT);
  const noHistory = runDelta(B, []);
  assert.equal(noHistory.status, 1, noHistory.stdout + noHistory.stderr);
  assert.match(noHistory.stderr, /기록이 없어/);
  assert.equal(countJson(ROOT), beforeNone);
  n++; console.log("ok - RPL-556: 기준 full 기록이 없으면 자동 계산하지 않고 거부한다(저장 0건)");

  // 8c-4. 후보 애매: 최신 MERGE_READY(A) 와 최신 full(C, CHANGES_REQUIRED) 이 다르면 자동으로 고르지 않는다.
  clearReceipts();
  putReceipt(good({ head_sha: A, grade: "gate" }));
  putReceipt(good({ head_sha: C, grade: "gate", verdict: "CHANGES_REQUIRED", findings: { blocker: 0, major: 1, minor: 0 } }));
  const beforeAmbig = countJson(ROOT);
  const ambiguous = runDelta(B, []);
  assert.equal(ambiguous.status, 1, ambiguous.stdout + ambiguous.stderr);
  assert.match(ambiguous.stderr, /후보/);
  assert.equal(countJson(ROOT), beforeAmbig);
  n++; console.log("ok - RPL-556: 기준 SHA 후보가 둘이면 자동으로 고르지 않고 명시 입력을 요구한다(저장 0건)");

  // 8c-5. 명시 base 가 맞으면 같은 상황에서 통과한다(후보 애매 상황의 명시 입력 경로).
  const explicitOk = runDelta(B, ["--base-sha", C]);
  assert.equal(explicitOk.status, 0, explicitOk.stdout + explicitOk.stderr);
  n++; console.log("ok - RPL-556: 후보가 애매해도 맞는 명시 --base-sha 는 저장한다");
  // ---- 8b. RPL-395 Delta 리뷰 지적(N1~N4) 회귀 ----
  // N1: recorder 가 준 grade 를 믿지 않는다. PR 등급은 기준 full 영수증 등급이다.
  clearReceipts();
  putReceipt(good({ head_sha: A, grade: "gate" }));
  putReceipt(delta({ head_sha: C, grade: "low", delta_grade: "low" }));
  const n1 = dverify(C);
  assert.equal(n1.ok, false, "grade=low 로 기록한 delta 가 경계 변경을 우회하면 안 된다");
  assert.equal(n1.stopped_reason, "review_receipt_insufficient");
  assert.match(n1.message, /기준 full 검수 기록 등급/);
  n++; console.log("ok - RPL-395 리뷰 N1: grade=low 로 기록한 delta 는 기준 등급과 달라 거부한다(경계 우회 차단)");

  // N3(a): 같은 SHA 의 delta 는 거부한다.
  clearReceipts();
  putReceipt(good({ head_sha: A, grade: "gate" }));
  putReceipt(delta({ head_sha: A, base_sha: A }));
  const n3a = dverify(A);
  assert.equal(n3a.ok, false, "같은 SHA delta 는 거부해야 한다");
  assert.match(n3a.message, /같은 SHA/);
  n++; console.log("ok - RPL-395 리뷰 N3: 기준과 같은 SHA 의 delta 는 거부한다");

  // N3(b): 기준 full 에 미해결 MAJOR 가 있으면 low delta 로 등급을 낮출 수 없다.
  clearReceipts();
  putReceipt(good({ head_sha: A, grade: "gate", verdict: "CHANGES_REQUIRED", findings: { blocker: 0, major: 2, minor: 0 } }));
  putReceipt(delta({ head_sha: B, grade: "gate", delta_grade: "low" }));
  const n3b = dverify(B);
  assert.equal(n3b.ok, false, "미해결 MAJOR 기준에 low delta 를 허용하면 안 된다");
  assert.match(n3b.message, /미해결 지적/);
  n++; console.log("ok - RPL-395 리뷰 N3: 기준 CHANGES_REQUIRED(MAJOR 2)에 low delta 를 거부한다");

  // N3(c): 기준이 MERGE_READY 이고 경계 밖 변경이면 low delta 를 받는다.
  clearReceipts();
  putReceipt(good({ head_sha: A, grade: "gate" }));
  putReceipt(delta({ head_sha: B, grade: "gate", delta_grade: "low" }));
  assert.equal(dverify(B).ok, true, dverify(B).message);
  n++; console.log("ok - RPL-395 리뷰 N3: 기준 MERGE_READY 이고 경계 밖이면 low delta 를 받는다");

  // N2(a): 가드·훅·지침·스킬 경로는 모두 경계다(구체 파일명으로 검사).
  const policyNow = JSON.parse(readFileSync(DEFAULT_POLICY_PATH, "utf8"));
  const CONCRETE_BOUNDARY = [
    "scripts/lib/review-receipt-merge-guard.mjs", "scripts/lib/review-receipt.mjs", "scripts/review-receipt.mjs",
    "scripts/oh-my-ai.mjs", "scripts/push-guard-hook.mjs", "scripts/lib/push-guard.mjs", "scripts/lib/merge-guard.mjs",
    "scripts/merge-runtime-hooks.mjs", "scripts/session-hook.mjs", "codex/hooks.json", "instructions/harness.md",
    "skills/agent-review/SKILL.md", "skills/dev-main-flow/SKILL.md", "skills/senior/SKILL.md",
    "skills/adaptive-goal-closure/SKILL.md", "scripts/pr-finish.mjs", "config/review-policy.json", "scripts/ci/run-all-tests.mjs",
  ];
  const notBoundary = CONCRETE_BOUNDARY.filter((f) => !isBoundaryPath(f, policyNow.delta));
  assert.deepEqual(notBoundary, [], `경계여야 할 경로가 경계로 판정되지 않음: ${notBoundary.join(", ")}`);
  n++; console.log("ok - RPL-395 리뷰 N2: 가드·훅·지침·스킬 구체 경로가 모두 경계로 판정된다");

  // N2(b): 병합 가드 파일만 바뀐 delta(등급 low)는 거부한다. base A -> 가드 커밋 E(B에서 분기).
  git("checkout", "-q", "--detach", B);
  const E = commit("scripts/lib/review-receipt-merge-guard.mjs", "// guard\n", "guard change");
  clearReceipts();
  putReceipt(good({ head_sha: A, grade: "gate" }));
  putReceipt(delta({ head_sha: E, grade: "gate", delta_grade: "low" }));
  const n2 = dverify(E);
  assert.equal(n2.ok, false, "병합 가드 파일 변경 delta low 는 거부해야 한다");
  assert.match(n2.message, /경계 경로/);
  n++; console.log("ok - RPL-395 리뷰 N2: 병합 가드 파일이 바뀐 delta low 는 거부한다");

  // N4: 비 ASCII 경로(scripts/ci/ 아래)도 경계 glob 에 걸린다. 인용된 경로로 빠져나가면 안 된다.
  git("checkout", "-q", "--detach", B);
  mkdirSync(join(repoDir, "scripts", "ci"), { recursive: true });
  const F = commit("scripts/ci/가나다.mjs", "// ko\n", "ci ko");
  clearReceipts();
  putReceipt(good({ head_sha: A, grade: "gate" }));
  putReceipt(delta({ head_sha: F, grade: "gate", delta_grade: "low" }));
  const n4 = dverify(F);
  assert.equal(n4.ok, false, "비 ASCII 경계 경로 변경 delta low 는 거부해야 한다");
  assert.match(n4.message, /경계 경로/);
  n++; console.log("ok - RPL-395 리뷰 N4: 비 ASCII 경로(scripts/ci/)도 경계로 판정해 delta low 를 거부한다");
  // ---- 8c. RPL-395 D1: 기준 선택·같은 SHA 재기록(append-only) 회귀 ----
  // Case 1: 과거의 깨끗한 full(A gate)을 기준으로 골라 뒤의 CHANGES_REQUIRED(B, MAJOR 2)를 건너뛸 수 없다.
  clearReceipts();
  putReceipt(good({ head_sha: A, grade: "gate" }));
  putReceipt(good({ head_sha: B, grade: "gate", verdict: "CHANGES_REQUIRED", findings: { blocker: 0, major: 2, minor: 0 } }));
  putReceipt(delta({ head_sha: C, base_sha: A, grade: "gate", delta_grade: "low" }));
  const case1 = dverify(C);
  assert.equal(case1.ok, false, "Case 1: 최신 full(B)이 아닌 A 기준의 low delta 는 거부해야 한다");
  assert.equal(case1.stopped_reason, "review_receipt_insufficient");
  assert.match(case1.message, /최신 full/);
  n++; console.log("ok - RPL-395 D1 Case 1: 과거 깨끗한 full 기준의 low delta 는 최신 CHANGES_REQUIRED full 을 건너뛰므로 거부한다");

  // Case 2: 낮은 full(A low) 기준의 delta 는 PR 최대 등급(B gate)을 우회할 수 없다.
  clearReceipts();
  putReceipt(good({ head_sha: A, grade: "low", reviewer_model: "sonnet", reviewer_effort: "low" }));
  putReceipt(good({ head_sha: B, grade: "gate" }));
  putReceipt(delta({ head_sha: E, base_sha: A, grade: "low", delta_grade: "low" }));
  const case2 = dverify(E);
  assert.equal(case2.ok, false, "Case 2: 가드 파일이 바뀐 A(low) 기준 delta 는 거부해야 한다");
  assert.equal(case2.stopped_reason, "review_receipt_insufficient");
  n++; console.log("ok - RPL-395 D1 Case 2: 낮은 과거 full 기준 delta 는 PR 최대 등급(gate)과 최신 기준 위반으로 거부한다");

  // Case 3: 같은 SHA 를 낮은 등급으로 다시 기록해도 이력의 gate 는 지워지지 않고, 그 낮은 full 은 병합 영수증이 되지 못한다.
  clearReceipts();
  putReceipt(good({ head_sha: A, grade: "gate" }));
  putReceipt(good({ head_sha: A, grade: "low", reviewer_model: "sonnet", reviewer_effort: "low" }));
  const hist3 = loadPrHistory(ROOT, REPO, PR).filter((r) => r.head_sha === A).map((r) => r.grade).sort();
  assert.deepEqual(hist3, ["gate", "low"], "같은 SHA 재기록은 덮어쓰지 않고 추가되어야 한다");
  const case3a = dverify(A);
  assert.equal(case3a.ok, false, "Case 3: 같은 SHA 를 낮은 등급으로 재기록한 full 은 병합 검수 기록이 아니다");
  assert.equal(case3a.stopped_reason, "review_receipt_insufficient");
  putReceipt(delta({ head_sha: B, base_sha: A, grade: "gate", delta_grade: "low" }));
  const case3b = dverify(B);
  assert.equal(case3b.ok, false, "Case 3: 등급을 낮춰 기록된 최신 full 은 delta 기준이 될 수 없다");
  assert.match(case3b.message, /낮습니다/);
  n++; console.log("ok - RPL-395 D1 Case 3: 같은 SHA 낮은 재기록은 gate 이력을 지우지 못하고 병합·delta 기준이 되지 못한다");

  // ---- 8d. RPL-395 D2: fail-closed 허용 목록. 목록 밖 파일은 모두 경계(한 파일씩 격리 검사) ----
  const D2_BOUNDARY = [
    "scripts/lib/user-local-state.mjs", "scripts/gh-merge-allow.mjs", "scripts/gh-api-read-allow.mjs",
    ".claude/agents/independent-reviewer.md", "scripts/git-identity-guard.mjs", "hooks/pre-commit",
    "hooks/git-identity/check.sh", "scripts/model-policy.mjs", "bin/tool", "Makefile", "setup.sh",
    "scripts/lib/oh-my-ai-dep.mjs", "docs/contracts/model-policy.md", "scripts/brand-new.mjs",
  ];
  for (const rel of D2_BOUNDARY) {
    git("checkout", "-q", "--detach", B);
    const X = commit(rel, "x\n", `d2 ${rel}`);
    clearReceipts();
    putReceipt(good({ head_sha: A, grade: "gate" }));
    putReceipt(delta({ head_sha: X, grade: "gate", delta_grade: "low" }));
    const r = dverify(X);
    assert.equal(r.ok, false, `D2: ${rel} 는 저위험 허용 목록 밖이므로 delta low 를 거부해야 한다`);
    assert.match(r.message, /경계 경로 또는 저위험/);
    n++; console.log(`ok - RPL-395 D2: ${rel} 는 경계로 판정되어 delta low 를 거부한다`);
  }
  // N1: 넓은 디렉터리(docs/**, skills/**, fixtures/**)는 저위험이 아니다. 게이트 문서·스킬·픽스처는 PR 등급을 유지한다.
  const N1_NOT_LOW = [
    "docs/harness/communication-spec.md", "docs/harness/x.md", "skills/ci-watch/SKILL.md", "skills/git-work-preflight/SKILL.md",
    "skills/work-assignment/SKILL.md", "skills/skill-index.json", "skills/new/SKILL.md", "fixtures/x.json",
  ];
  for (const rel of N1_NOT_LOW) {
    git("checkout", "-q", "--detach", B);
    const X = commit(rel, "x\n", `n1 ${rel}`);
    clearReceipts();
    putReceipt(good({ head_sha: A, grade: "gate" }));
    putReceipt(delta({ head_sha: X, grade: "gate", delta_grade: "low" }));
    const r = dverify(X);
    assert.equal(r.ok, false, `N1: ${rel} 는 저위험이 아니므로 gate 문서 delta low 를 거부해야 한다`);
    assert.match(r.message, /경계 경로 또는 저위험/);
    n++; console.log(`ok - RPL-395 N1: ${rel} 는 저위험이 아니어서 delta low 를 거부한다`);
  }
  // 저위험 허용 목록(docs/context/**, docs/examples/**)만 낮출 수 있다.
  for (const rel of ["docs/context/a.md", "docs/examples/a.md"]) {
    git("checkout", "-q", "--detach", B);
    const X = commit(rel, "x\n", `d2 ok ${rel}`);
    clearReceipts();
    putReceipt(good({ head_sha: A, grade: "gate" }));
    putReceipt(delta({ head_sha: X, grade: "gate", delta_grade: "low" }));
    assert.equal(dverify(X).ok, true, `D2: ${rel} 는 저위험 허용 목록이므로 delta low 를 받는다`);
    n++; console.log(`ok - RPL-395 D2: ${rel} 는 저위험으로 판정되어 delta low 를 받는다`);
  }
  // N2: 최신 파일이 이력보다 뒤처진 상태(이력 기록 후 최신 파일 기록 전 중단, 또는 순서 뒤집힘)는 거부한다.
  clearReceipts();
  const inOrder = [good({ head_sha: A, grade: "gate" }), good({ head_sha: B, grade: "gate" })];
  writeBoundReceipt(inOrder[0], { root: ROOT });
  writeBoundReceipt(inOrder[1], { root: ROOT });
  assert.equal(dverify(B).ok, true, "N2: 순서대로 기록된 최신(B)은 통과한다");
  writeFileSync(receiptFilePath(ROOT, REPO, PR), JSON.stringify(inOrder[0]));  // 최신 파일만 뒤처진 상태
  const n2tail = dverify(A);
  assert.equal(n2tail.ok, false, "N2: 최신 파일이 이력 마지막 항목과 다르면 거부해야 한다");
  assert.equal(n2tail.stopped_reason, "review_receipt_invalid");
  assert.match(n2tail.message, /마지막 full 항목/);
  n++; console.log("ok - RPL-395 N2: 최신 파일이 이력보다 뒤처지면(기록 순서 불일치) 거부한다");
  clearReceipts();
}

// ---- 9. RPL-460: 요청 강도(requested)와 관측 강도(effective)를 나눠 판정한다 ----
// effective=UNKNOWN 은 어떤 강도로도 간주하지 않는다. 강도와 무관하게 허용되는 등급만 통과하고, 나머지는 EVIDENCE_INSUFFICIENT 로 막는다.
{
  const EVIDENCE = "review_receipt_evidence_insufficient";
  // RPL-401 MAJOR-2: codex 영수증은 실행 결합(codexRunnerBound)을 함께 둔다.
  const unknownGate = () => good({
    grade: "gate", reviewer_provider: "codex", reviewer_model: "prov-a-m1", reviewer_effort: "high",
    reviewer_effort_requested: "high", reviewer_effort_effective: "UNKNOWN", effort_evidence: "requested_only", ...codexRunnerBound,
  });
  const observed = (effective) => good({
    grade: "gate", reviewer_provider: "codex", reviewer_model: "prov-a-m1", reviewer_effort: "high",
    reviewer_effort_requested: "high", reviewer_effort_effective: effective, effort_evidence: "runtime_observed", ...codexRunnerBound,
  });
  const verifyPriv = (e = privEnv) => verifyIn(e);

  // (1) RPL-544 P2 기대값 변경: requested=high 가 이 모델·정책에서 gate 적격이면 관측 UNKNOWN 이어도 요청 적격으로 통과한다(라벨 requested-eligible).
  // 관측 강도는 여전히 UNKNOWN 이며, 관측 증거로 기록하지 않는다.
  clearReceipts(); putReceipt(unknownGate());
  let r = verifyPriv();
  assert.equal(r.ok, true, r.message);
  assert.equal(r.evidence, "requested-eligible");
  n++; console.log("ok - RPL-544 P2: requested=high 가 적격이면 effective=UNKNOWN 이어도 gate 를 요청 적격으로 통과한다(관측 라벨 없음)");
  // (1b) 요청 강도가 정책 단계 밖(ultra)이면 적격 판정을 하지 않고 EVIDENCE_INSUFFICIENT 로 차단한다(fail-closed).
  clearReceipts(); putReceipt({ ...unknownGate(), reviewer_effort: "ultra", reviewer_effort_requested: "ultra" });
  r = verifyPriv();
  assert.equal(r.ok, false, "요청 강도가 정책 밖이면 UNKNOWN 을 적격으로 보지 않는다");
  assert.equal(r.stopped_reason, EVIDENCE, r.message);
  n++; console.log("ok - RPL-544 P2: 요청 강도가 정책 밖이면 gate 는 EVIDENCE_INSUFFICIENT 로 차단한다");

  // (2) effective=high 관측 → 통과.
  clearReceipts(); putReceipt(observed("high"));
  r = verifyPriv();
  assert.equal(r.ok, true, r.message);
  n++; console.log("ok - RPL-460: effective=high 를 런타임이 관측하면 gate 를 통과한다");

  // (3) effective=medium 관측, high 요구 → 거부. 강도 부족이지 증거 부족 사유가 아니다.
  clearReceipts(); putReceipt(observed("medium"));
  r = verifyPriv();
  assert.equal(r.ok, false);
  assert.equal(r.stopped_reason, "review_receipt_insufficient", r.message);
  assert.doesNotMatch(r.message, /EVIDENCE_INSUFFICIENT/);
  n++; console.log("ok - RPL-460: effective=medium 관측은 high 요구 등급을 거부한다(증거 부족과 구분)");

  // (4) 옛 영수증(필드 1개) 읽기: 오류 없이 해석되고 UNKNOWN 규칙이 적용된다. UNKNOWN 은 dev 통합 브랜치 low 에서만 허용(RPL-495), base 없는 검증은 차단, gate 는 차단.
  // RPL-544 P2 기대값 변경: 병합 경로는 관측 UNKNOWN 이면 요청 강도로 적격을 본다. 요청 강도(low·medium)가 등급 기준을 충족하면 base 와 무관하게 통과한다(라벨 requested-eligible).
  clearReceipts(); putLegacy(oldStyle({ grade: "low", reviewer_model: "sonnet", reviewer_effort: "low" }));
  r = verify();
  assert.equal(r.ok, true, r.message);
  assert.equal(r.evidence, "requested-eligible");
  clearReceipts(); putLegacy(oldStyle({ grade: "gate", reviewer_model: "opus", reviewer_effort: "medium" }));
  r = verify();
  assert.equal(r.ok, true, r.message);
  assert.equal(r.evidence, "requested-eligible");
  // 요청 강도가 정책 밖(ultra)이면 어떤 등급이든 차단한다(fail-closed).
  clearReceipts(); putLegacy(oldStyle({ grade: "low", reviewer_model: "sonnet", reviewer_effort: "ultra" }));
  r = verify();
  assert.equal(r.ok, false, "요청 강도가 정책 밖이면 옛 low 영수증도 통과하면 안 된다");
  assert.equal(r.stopped_reason, EVIDENCE, r.message);
  n++; console.log("ok - RPL-460·RPL-495: 옛 영수증(필드 1개)은 오류 없이 읽히고, base 없는 UNKNOWN 과 gate 는 EVIDENCE_INSUFFICIENT 로 차단된다");

  // (5) 강도 무관 허용: 정책이 아는 모든 강도가 이 모델에서 gate 이상으로 허용되면 UNKNOWN 도 통과한다. 하나라도 빠지면 차단.
  const ALL = ["low", "medium", "high", "xhigh", "max"];
  const FULL_MODEL = { provider: "openai", family: "fam-d", version: "1", id: "prov-d-m4", enabled: true,
    efforts: { low: true, medium: true, high: true, xhigh: true, max: true }, modes: { standard: true, fast: false } };
  const fullGrades = (levels) => ({ gate: levels.map((effort) => ({ provider: "openai", model: "prov-d-m4", effort })) });
  const fullEnv = privEnvWith(privPolicy({ models: [...PRIV_MODELS, FULL_MODEL], review_grades: fullGrades(ALL) }), "rpl460-full");
  const partialEnv = privEnvWith(privPolicy({ models: [...PRIV_MODELS, FULL_MODEL], review_grades: fullGrades(ALL.filter((e) => e !== "max")) }), "rpl460-partial");
  const dUnknown = () => good({ grade: "gate", reviewer_provider: "codex", reviewer_model: "prov-d-m4", reviewer_effort: "high",
    reviewer_effort_requested: "high", reviewer_effort_effective: "UNKNOWN", effort_evidence: "requested_only", ...codexRunnerBound });
  clearReceipts(); putReceipt(dUnknown());
  r = verifyPriv(fullEnv);
  assert.equal(r.ok, true, `모든 강도가 gate 이상이면 UNKNOWN 도 통과해야 한다: ${r.message}`);
  n++; console.log("ok - RPL-460: 정책이 아는 모든 강도가 gate 이상이면 effective=UNKNOWN 도 통과한다(강도 무관 허용)");
  // RPL-544 P2 기대값 변경: 병합 경로의 UNKNOWN 은 "모든 강도 보장"이 아니라 요청 강도 적격으로 판정한다.
  // 요청 강도(high)가 이 모델에서 gate 적격이면 max 가 빠져 있어도 통과한다(라벨 requested-eligible). 강도 단언을 약화한 것이 아니라 판정 기준이 바뀐 것이다.
  r = verifyPriv(partialEnv);
  assert.equal(r.ok, true, r.message);
  assert.equal(r.evidence, "requested-eligible");
  n++; console.log("ok - RPL-544 P2: 강도 하나(max)가 빠진 정책이어도 요청 강도가 적격이면 UNKNOWN 을 요청 적격으로 통과한다");

  // (6) 강도 증거 필드가 서로 맞지 않으면 형식 오류로 거부한다.
  const badShapes = [
    good({ reviewer_effort_requested: "low", reviewer_effort_effective: "high", effort_evidence: "runtime_observed" }),
    good({ reviewer_effort_requested: "medium", reviewer_effort_effective: "UNKNOWN", effort_evidence: "runtime_observed" }),
    good({ reviewer_effort_requested: "medium", reviewer_effort_effective: "high", effort_evidence: "requested_only" }),
    good({ reviewer_effort_requested: "medium", reviewer_effort_effective: "HIGH", effort_evidence: "runtime_observed" }),
    good({ reviewer_effort_requested: "medium", reviewer_effort_effective: "medium", effort_evidence: "trusted" }),
  ];
  for (const bad of badShapes) {
    clearReceipts(); putRaw(bad);
    r = verifyPriv();
    assert.equal(r.ok, false);
    assert.equal(r.stopped_reason, "review_receipt_invalid", `형식 오류로 거부해야 한다: ${JSON.stringify(bad).slice(0, 160)} -> ${r.stopped_reason}`);
  }
  n++; console.log("ok - RPL-460: 강도 증거 필드가 서로 맞지 않으면 형식 오류로 거부한다");

  // (7) 옛 영수증(강도 증거 필드 없음, effective=UNKNOWN)은 관측 강도로 인정하지 않는다.
  // RPL-544 P2 기대값 변경: 요청 강도(high)가 이 모델에서 적격이면 요청 적격(requested-eligible)으로 통과한다.
  // 대신 관측 라벨(runtime_observed)을 붙이지 않는 것을 단언한다. 판정 기준이 바뀐 것이지 관측 증거를 위조하는 경로는 생기지 않는다.
  // high·expert 는 P2 와 무관하게 비공개 review_grades 가 없으면 RPL-395 규칙으로 막힌다(증거 단계 이후 판정).
  for (const grade of ["standard", "gate"]) {
    clearReceipts(); putLegacy(oldStyle({ grade, reviewer_model: "opus", reviewer_effort: "high" }));
    r = verify();
    assert.equal(r.ok, true, `${grade}: 요청 강도가 적격이면 통과해야 한다(P2): ${r.message}`);
    assert.equal(r.evidence, "requested-eligible", `${grade}: 관측 라벨이 아니라 요청 적격 라벨이어야 한다`);
    assert.notEqual(r.evidence, "runtime_observed");
  }
  for (const grade of ["high", "expert"]) {
    clearReceipts(); putLegacy(oldStyle({ grade, reviewer_model: "opus", reviewer_effort: "high" }));
    r = verify();
    assert.equal(r.ok, false, `${grade}: 비공개 review_grades 없이는 막혀야 한다`);
    assert.match(r.message, /review_grades/, `${grade}: 등급 정책 사유로 막혀야 한다: ${r.message}`);
    assert.notEqual(r.evidence, "runtime_observed");
  }
  n++; console.log("ok - RPL-544 P2: 옛 standard·gate 영수증(강도 증거 없음)은 요청 적격으로 통과하고 관측 라벨은 붙지 않는다. high·expert 는 review_grades 없으면 여전히 막힌다");

  // (8) CLI: --reviewer-effort 는 requested, --reviewer-effort-effective 를 줄 때만 관측 강도가 된다.
  const cliBase = ["record", "--repo", REPO, "--pr", String(PR), "--sha", SHA, "--verdict", "MERGE_READY", "--grade", "gate",
    "--reviewer-provider", "codex", "--reviewer-model", "prov-a-m1", "--reviewer-effort", "high", "--round", "1",
    "--blocker", "0", "--major", "0", "--minor", "0", "--reviewer-id", "reviewer-a", "--writer-id", "writer-b"];
  const noFlag = parseCliArgs(cliBase);
  assert.equal(noFlag.reviewer_effort, "high");
  assert.equal(noFlag.reviewer_effort_effective, "UNKNOWN");
  assert.equal(noFlag.effort_evidence, "requested_only");
  const withFlag = parseCliArgs([...cliBase, "--reviewer-effort-effective", "high"]);
  assert.equal(withFlag.reviewer_effort_effective, "high");
  // RPL-544 A-1 기대값 변경: 수동 --reviewer-effort-effective 는 바인딩(codex_runner_binding) 없는 자기 신고이므로 self_reported 다.
  // 관측(runtime_observed)은 --codex-runner-result 바인딩 경로로만 만든다(test-cross-runtime-codex-exec 에서 검증).
  assert.equal(withFlag.effort_evidence, "self_reported");
  assert.throws(() => parseCliArgs([...cliBase, "--reviewer-effort-effective", "UNKNOWN"]), /reviewer-effort-effective/);
  assert.throws(() => parseCliArgs([...cliBase, "--reviewer-effort-effective", "ultra"]), /reviewer-effort-effective/);
  n++; console.log("ok - RPL-460: CLI 기본값은 UNKNOWN·requested_only, --reviewer-effort-effective 를 줄 때만 runtime_observed 가 된다");

  // (9) CLI 기록 경로 end-to-end. RPL-401 MAJOR-2: codex 기록은 --codex-runner-result 없이는 병합 검증을 통과하지 못한다.
  // 기록 자체는 되지만(record ok), 병합 검증은 실행 결합 없음으로 거부한다. 통과 경로는 9b(--codex-runner-result)에서 본다.
  clearReceipts();
  const recNo = runRecord(parseCliArgs(cliBase), { env: privEnv });
  assert.equal(recNo.ok, true, `codex 기록 자체는 통과해야 한다: ${recNo.message}`);
  const verNo = verifyPriv();
  assert.equal(verNo.ok, false, "실행 결합 없는 codex 기록은 병합 검증을 통과하면 안 된다(RPL-401 MAJOR-2)");
  assert.match(verNo.message, /Codex 실행 결합 없음/);
  clearReceipts();
  const recYes = runRecord(parseCliArgs([...cliBase, "--reviewer-effort-effective", "high"]), { env: privEnv });
  assert.equal(recYes.ok, true, recYes.message);
  assert.equal(verifyPriv().ok, false, "수동 관측(자기 신고)만으로는 codex 병합 검증을 통과하지 못한다(RPL-401 MAJOR-2)");
  n++; console.log("ok - RPL-460·RPL-401: CLI codex 기록은 기록되지만 실행 결합이 없으면 병합 검증에서 거부된다");
}


// ---- 9b. RPL-401: Codex 검수 실행 결과(--codex-runner-result)를 영수증 관측 강도로 연결한다 ----
{
  const runnerDir = join(stateHome, "runner-results");
  mkdirSync(runnerDir, { recursive: true });
  const okResult = { status: "SUCCEEDED", threadId: "thr-1", turnId: "turn-1", processTreeExitConfirmed: true,
    effective: { model: "prov-a-m1", effort: "high" },
    reviewBinding: { repo: REPO, pr: PR, headSha: SHA, reviewerId: "reviewer-a" } };
  const boundTo = { repo: REPO, pr: PR, sha: SHA, reviewer_id: "reviewer-a", thread_id: "thr-1", turn_id: "turn-1" };
  const runnerFile = (name, obj) => {
    const f = join(runnerDir, `${name}.json`);
    writeFileSync(f, typeof obj === "string" ? obj : JSON.stringify(obj));
    return f;
  };
  const cliCodex = ["record", "--repo", REPO, "--pr", String(PR), "--sha", SHA, "--verdict", "MERGE_READY", "--grade", "gate",
    "--reviewer-provider", "codex", "--reviewer-model", "prov-a-m1", "--reviewer-effort", "high", "--round", "1",
    "--blocker", "0", "--major", "0", "--minor", "0", "--reviewer-id", "reviewer-a", "--writer-id", "writer-b"];
  const runnerArgs = (obj) => [...cliCodex, "--codex-runner-result", runnerFile(`case-${Math.random().toString(36).slice(2)}`, obj)];

  // 성공: 관측 model/effort 가 effective 가 되고 threadId/turnId 가 영수증에 남는다.
  const okParsed = parseCliArgs(runnerArgs(okResult));
  assert.equal(okParsed.reviewer_effort_effective, "high");
  assert.equal(okParsed.effort_evidence, "runtime_observed");
  assert.deepEqual(okParsed.codex_runner_binding, boundTo);
  clearReceipts();
  const okRec = runRecord(parseCliArgs(runnerArgs(okResult)), { env: privEnv });
  assert.equal(okRec.ok, true, okRec.message);
  const okFile = JSON.parse(readFileSync(okRec.file, "utf8"));
  assert.equal(okFile.reviewer_effort_effective, "high");
  assert.equal(okFile.effort_evidence, "runtime_observed");
  assert.deepEqual(okFile.codex_runner_binding, boundTo);
  assert.equal(okFile.reviewer_model, "prov-a-m1");
  assert.equal(okFile.head_sha, SHA);
  n++; console.log("ok - RPL-401: 성공한 Codex 실행 결과는 관측 강도(runtime_observed)와 threadId/turnId 를 영수증에 남긴다");

  // 불일치·미종료·누락: 강도는 UNKNOWN(requested_only)으로 남고, 기록은 되지만 gate 검증은 거부된다.
  const unknownCases = [
    ["MODEL_MISMATCH", { ...okResult, effective: { model: "prov-b-m9", effort: "high" } }],
    ["EFFORT_MISMATCH", { ...okResult, effective: { model: "prov-a-m1", effort: "low" } }],
    ["NOT_SUCCEEDED", { ...okResult, status: "FAILED" }],
    ["PROCESS_TREE_UNCONFIRMED", { ...okResult, processTreeExitConfirmed: false }],
    ["THREAD_ID_MISSING", { ...okResult, threadId: "" }],
    ["TURN_ID_MISSING", { ...okResult, turnId: undefined }],
    ["EFFECTIVE_MISSING", { ...okResult, effective: undefined }],
    // 바인딩이 아예 없을 때만 UNKNOWN 이다(BINDING_MISSING). 값이 다르거나 형식이 틀리면 아래 거부 목록으로 간다.
    ["BINDING_MISSING", { ...okResult, reviewBinding: undefined }],
  ];
  for (const [code, obj] of unknownCases) {
    const parsed = parseCliArgs(runnerArgs(obj));
    assert.equal(parsed.reviewer_effort_effective, "UNKNOWN", code);
    assert.equal(parsed.effort_evidence, "requested_only", code);
    assert.equal(parsed.codex_runner_observation.code, code);
    assert.equal(parsed.codex_runner_binding, undefined, code);
  }
  // RPL-401 F1: 값이 다른 바인딩·형식이 틀린 바인딩은 UNKNOWN 으로 낮추지 않고 사용법 오류로 거부한다(저장 안 함).
  // low·standard 포함 모든 등급에서 같다. 바인딩이 아예 없는 경우(BINDING_MISSING)만 UNKNOWN 이다.
  const rejectBinding = [
    ["다른 PR", { ...okResult, reviewBinding: { ...okResult.reviewBinding, pr: PR + 1 } }, "BINDING_MISMATCH"],
    ["다른 HEAD", { ...okResult, reviewBinding: { ...okResult.reviewBinding, headSha: OTHER } }, "BINDING_MISMATCH"],
    ["다른 검수자", { ...okResult, reviewBinding: { ...okResult.reviewBinding, reviewerId: "reviewer-z" } }, "BINDING_MISMATCH"],
    ["다른 저장소", { ...okResult, reviewBinding: { ...okResult.reviewBinding, repo: "ranikun-labs/other" } }, "BINDING_MISMATCH"],
    ["필드 누락", { ...okResult, reviewBinding: { repo: REPO, pr: PR, reviewerId: "reviewer-a" } }, "BINDING_MALFORMED"],
    ["형식 오류(객체 아님)", { ...okResult, reviewBinding: "reviewer-a" }, "BINDING_MALFORMED"],
  ];
  for (const grade of ["low", "standard", "gate"]) {
    for (const [label, obj, code] of rejectBinding) {
      const argv = runnerArgs(obj).map((x, i, a) => (a[i - 1] === "--grade" ? grade : x));
      assert.throws(() => parseCliArgs(argv), /검수 바인딩이 맞지 않습니다/, `${grade} ${label} ${code}`);
    }
  }
  n++; console.log("ok - RPL-401 F1: 값이 다르거나 형식이 틀린 Codex 바인딩은 low·standard·gate 모두 record 에서 사용법 오류로 거부된다");

  // verify 반례: 저장된 바인딩이 영수증과 다르면 low·standard 도 등급과 무관하게 거부된다(강도 UNKNOWN 으로 통과하지 않는다).
  for (const grade of ["low", "standard"]) {
    clearReceipts();
    putReceipt({ grade, reviewer_provider: "codex", reviewer_model: "prov-a-m1", reviewer_effort: "high",
      reviewer_id: "reviewer-a", writer_id: "writer-b", codex_runner_binding: { ...boundTo, sha: OTHER } });
    const v = verifyIn(privEnv);
    assert.equal(v.ok, false, `${grade}: 바인딩 HEAD 가 다르면 verify 는 거부해야 한다`);
    assert.match(JSON.stringify(v), /review_receipt_mismatch/, `${grade}: 거부 사유는 mismatch 여야 한다`);
    clearReceipts();
    putReceipt({ grade, reviewer_provider: "codex", reviewer_model: "prov-a-m1", reviewer_effort: "high",
      reviewer_id: "reviewer-a", writer_id: "writer-b", codex_runner_binding: { ...boundTo, reviewer_id: "reviewer-z" } });
    assert.equal(verifyIn(privEnv).ok, false, `${grade}: 바인딩 검수자가 다르면 verify 는 거부해야 한다`);
  }
  n++; console.log("ok - RPL-401 F1: low·standard 영수증도 저장된 바인딩이 어긋나면 verify 가 mismatch 로 거부한다");
  // RPL-544 P2 fail-closed: 실행 결과가 요청과 다른 모델·강도를 명시한 기록(MODEL_MISMATCH·EFFORT_MISMATCH)은
  // 요청 적격으로 덮지 않는다(라이브러리 requestedEligibilityApplies 에서 차단). 관측 없음(UNKNOWN)은 요청 적격 경로를 쓴다.
  clearReceipts();
  const badRec = runRecord(parseCliArgs(runnerArgs({ ...okResult, effective: { model: "prov-b-m9", effort: "high" } })), { env: privEnv });
  assert.equal(badRec.ok, false, "관측 실패면 gate 영수증은 거부되어야 한다");
  assert.match(badRec.message, /EVIDENCE_INSUFFICIENT/);
  n++; console.log("ok - RPL-401: 불일치·미종료·누락이면 강도는 UNKNOWN 으로 남고 gate 검증은 거부된다");

  // 입력 오류: 파일 없음·JSON 아님·Claude 경로·effective 옵션과 동시 사용·model/effort 누락은 사용법 오류다.
  assert.throws(() => parseCliArgs([...cliCodex, "--codex-runner-result", join(runnerDir, "missing.json")]), /codex-runner-result/);
  assert.throws(() => parseCliArgs([...cliCodex, "--codex-runner-result", runnerFile("bad-json", "{not json")]), /JSON/);
  assert.throws(() => parseCliArgs([...cliCodex, "--reviewer-effort-effective", "high", "--codex-runner-result", runnerFile("both", okResult)]), /함께/);
  const claudeCli = cliCodex.map((x, i) => (cliCodex[i - 1] === "--reviewer-provider" ? "claude" : x));
  assert.throws(() => parseCliArgs([...claudeCli, "--codex-runner-result", runnerFile("claude", okResult)]), /codex 일 때만/);
  const noProvider = cliCodex.filter((x, i) => !(x === "--reviewer-provider" || cliCodex[i - 1] === "--reviewer-provider"));
  assert.throws(() => parseCliArgs([...noProvider, "--codex-runner-result", runnerFile("noprov", okResult)]), /codex 일 때만/);
  const noModel = cliCodex.filter((x, i) => !(x === "--reviewer-model" || cliCodex[i - 1] === "--reviewer-model"));
  assert.throws(() => parseCliArgs([...noModel, "--codex-runner-result", runnerFile("nomodel", okResult)]), /reviewer-model/);
  n++; console.log("ok - RPL-401: 파일 없음·JSON 오류·Claude 경로·옵션 충돌·model 누락은 사용법 오류로 거부된다");

  // verify 단계: 저장된 바인딩이 영수증의 repo·pr·sha·reviewer_id 와 어긋나면 관측 강도를 인정하지 않는다.
  clearReceipts();
  putReceipt(codexGate({ reviewer_id: "reviewer-a", writer_id: "writer-b",
    codex_runner_binding: { ...boundTo, sha: OTHER } }));
  const badBind = verifyIn(privEnv);
  assert.equal(badBind.ok, false, "바인딩 HEAD 가 영수증과 다르면 gate 검증은 거부되어야 한다");
  assert.match(JSON.stringify(badBind), /review_receipt_mismatch/);
  clearReceipts();
  putReceipt(codexGate({ reviewer_id: "reviewer-a", writer_id: "writer-b", codex_runner_binding: { ...boundTo }, codex_runner_observation: { ok: true } }));
  assert.equal(verifyIn(privEnv).ok, true, "바인딩이 영수증과 같고 실행이 성공이면 관측 강도로 통과해야 한다(대조군)");
  n++; console.log("ok - RPL-401: verify 는 저장된 바인딩이 영수증과 어긋나면 관측 강도를 인정하지 않고, 같으면 통과시킨다");
  clearReceipts();

  // Claude 경로는 바뀌지 않는다: 러너 결과 옵션이 없으면 강도는 UNKNOWN·requested_only, binding 없음.
  const claudeOnly = parseCliArgs(["record", "--repo", REPO, "--pr", String(PR), "--sha", SHA, "--verdict", "MERGE_READY", "--grade", "gate",
    "--reviewer-model", "opus", "--reviewer-effort", "medium", "--round", "1", "--blocker", "0", "--major", "0", "--minor", "0",
    "--reviewer-id", "reviewer-a", "--writer-id", "writer-b"]);
  assert.equal(claudeOnly.reviewer_effort_effective, "UNKNOWN");
  assert.equal(claudeOnly.effort_evidence, "requested_only");
  assert.equal(claudeOnly.codex_runner_binding, undefined);
  assert.equal(claudeOnly.codex_runner_observation, undefined);
  n++; console.log("ok - RPL-401: 옵션을 주지 않은 Claude 경로는 기존과 같이 UNKNOWN·requested_only 다");
  clearReceipts();
}


// ---- 10. RPL-460 보완: UNKNOWN 판정은 비공개 정책에서 "켜진" 강도만 본다(꺼진 강도는 검사 대상이 아니다) ----
{
  const FX_PART = { provider: "openai", family: "fam-e", version: "1", id: "prov-e-m5", enabled: true,
    efforts: { low: true, medium: true, high: true, xhigh: false, max: false }, modes: { standard: true, fast: false } };
  const FX_DISABLED = { provider: "openai", family: "fam-f", version: "1", id: "prov-f-m6", enabled: false,
    efforts: { low: true, medium: true, high: true, xhigh: true, max: true }, modes: { standard: true, fast: false } };
  const FX_ALL_OFF = { provider: "openai", family: "fam-g", version: "1", id: "prov-g-m7", enabled: true,
    efforts: { low: false, medium: false, high: false, xhigh: false, max: false }, modes: { standard: true, fast: false } };
  const EVIDENCE = "review_receipt_evidence_insufficient";
  const unk = (model) => good({
    grade: "gate", reviewer_provider: "codex", reviewer_model: model, reviewer_effort: "high",
    reviewer_effort_requested: "high", reviewer_effort_effective: "UNKNOWN", effort_evidence: "requested_only", ...codexRunnerBound,
  });
  const runCase = (name, model, reviewGrades) => {
    const e = privEnvWith(privPolicy({ models: [...PRIV_MODELS, FX_PART, FX_DISABLED, FX_ALL_OFF], review_grades: reviewGrades }), name);
    clearReceipts(); putReceipt(unk(model));
    return verifyIn(e);
  };
  const onLevelsOk = { gate: [
    { provider: "openai", model: "prov-e-m5", effort: "low" },
    { provider: "openai", model: "prov-e-m5", effort: "medium" },
    { provider: "openai", model: "prov-e-m5", effort: "high" },
  ] };

  // (a) 켜진 강도 전부가 gate 이상이고 꺼진 강도(xhigh, max)는 목록에 없다 → 통과해야 한다(수정 전에는 꺼진 xhigh 때문에 차단).
  let r = runCase("rpl460b-a", "prov-e-m5", onLevelsOk);
  assert.equal(r.ok, true, `켜진 강도 전부 허용이면 꺼진 강도 미등록과 무관하게 통과해야 한다: ${r.message}`);
  n++; console.log("ok - RPL-460 보완(a): 켜진 강도가 전부 gate 이상이면 꺼진 강도 미등록과 무관하게 UNKNOWN 을 통과한다");

  // (b1) RPL-544 P2 기대값 변경: 켜진 강도 하나(medium)가 목록에 없어도 요청 강도(high)가 gate 적격이면 요청 적격으로 통과한다.
  // 예전 규칙(켜진 강도 전부가 목록에 있어야 함)은 관측 UNKNOWN 을 모든 강도 보장으로 본 것이며, P2 는 요청 강도 단계로 판정한다.
  r = runCase("rpl460b-b1", "prov-e-m5", { gate: onLevelsOk.gate.filter((t) => t.effort !== "medium") });
  assert.equal(r.ok, true, `요청 강도(high)가 적격이면 통과해야 한다(P2): ${r.message}`);
  assert.equal(r.evidence, "requested-eligible");
  n++; console.log("ok - RPL-460 보완(b1, RPL-544 P2): 요청 강도가 적격이면 다른 켜진 강도의 목록 누락과 무관하게 요청 적격으로 통과한다");

  // (b2) 켜진 강도 high 가 gate 보다 낮은 등급(high)에만 있다 → 등급 미달로 차단.
  r = runCase("rpl460b-b2", "prov-e-m5", { gate: onLevelsOk.gate.filter((t) => t.effort !== "high"), high: [{ provider: "openai", model: "prov-e-m5", effort: "high" }] });
  assert.equal(r.ok, false, "켜진 강도가 요구 등급보다 낮으면 차단해야 한다");
  // RPL-544 P2 사유 변경: 요청 강도(high)가 gate 목록에 없어 등급 미달로 막힌다(review_receipt_insufficient). 차단 자체는 그대로다.
  assert.equal(r.stopped_reason, "review_receipt_insufficient", r.message);
  n++; console.log("ok - RPL-460 보완(b2): 켜진 강도가 요구 등급 미달이면 차단한다");

  // (c1) 모델이 정책에 없다 → 차단(완화 금지).
  r = runCase("rpl460b-c1", "prov-h-m8", onLevelsOk);
  assert.equal(r.ok, false, "정책에 없는 모델은 차단해야 한다");
  // RPL-544 P2 사유 변경: 요청 적격 판정에서 모델이 gate 목록에 없어 review_receipt_insufficient 로 막힌다. 차단 자체는 그대로다.
  assert.equal(r.stopped_reason, "review_receipt_insufficient", r.message);
  n++; console.log("ok - RPL-460 보완(c1): 정책에 없는 모델은 EVIDENCE_INSUFFICIENT 로 차단한다");

  // (c2) 모델이 disabled 다 → 차단.
  r = runCase("rpl460b-c2", "prov-f-m6", onLevelsOk);
  assert.equal(r.ok, false, "disabled 모델은 차단해야 한다");
  // RPL-544 P2 사유 변경: disabled 모델은 gate 목록에 없어 review_receipt_insufficient 로 막힌다. 차단 자체는 그대로다.
  assert.equal(r.stopped_reason, "review_receipt_insufficient", r.message);
  n++; console.log("ok - RPL-460 보완(c2): disabled 모델은 EVIDENCE_INSUFFICIENT 로 차단한다");

  // (c3) 모델은 켜져 있으나 켜진 강도가 0개 → 차단(검사할 강도가 없으면 통과시키지 않는다).
  r = runCase("rpl460b-c3", "prov-g-m7", onLevelsOk);
  assert.equal(r.ok, false, "켜진 강도가 0개인 모델은 차단해야 한다");
  // RPL-544 P2 사유 변경: 켜진 강도가 없어 gate 적격이 없으므로 review_receipt_insufficient 로 막힌다. 차단 자체는 그대로다.
  assert.equal(r.stopped_reason, "review_receipt_insufficient", r.message);
  n++; console.log("ok - RPL-460 보완(c3): 켜진 강도가 0개인 모델은 EVIDENCE_INSUFFICIENT 로 차단한다");
}
// ---- 11. RPL-471: legacy 모델 계열 판정은 이름 부분 문자열이 아니라 공식 형태 토큰으로만 인정한다 ----
// 우회 예: 임의 이름에 상위 계열 단어(opus)만 붙이면 gate 검수자로 통과했다. 비공개 정책이 없는 legacy 경로에서 도달한다.
{
  const legacyCheck = (grade, model) => {
    clearReceipts();
    putReceipt(good({ grade, reviewer_model: model, reviewer_effort: "high" }));
    return verify();
  };
  // 인정돼야 하는 공식 형태(회귀): 계열 단어가 독립 토큰이고 이름이 공식 형태다.
  const officialPass = [["gate", "opus"], ["gate", "claude-opus-4"], ["gate", "claude-3-opus-20240229"], ["gate", "Claude_Opus.4"],
    ["low", "sonnet"], ["low", "claude-3-5-sonnet-20241022"], ["standard", "opus"]];
  for (const [g, m] of officialPass) {
    const r = legacyCheck(g, m);
    assert.equal(r.ok, true, `공식 형태 ${m} 은 ${g} 에서 통과해야 한다: ${r.message}`);
  }
  n++; console.log("ok - RPL-471 회귀: 공식 형태 모델 이름(alias·claude-계열 토큰)은 기존대로 통과한다");

  // 우회·모호 이름: 상위 계열 단어가 들어 있어도 공식 형태가 아니거나 계열이 모호하면 인정하지 않는다(insufficient 로 차단).
  const bypass = [
    ["gate", "fake-opus"], ["gate", "opus-lookalike"], ["gate", "FAKE-OPUS"], ["gate", "unrelated-opus-clone"],
    ["gate", "opus4"], ["low", "claude-opus-sonnet-fake"], ["gate", "claude-opus-haiku-fake"], ["low", "fake-haiku"],
  ];
  for (const [g, m] of bypass) {
    const r = legacyCheck(g, m);
    assert.equal(r.ok, false, `우회 이름 ${m} 이 ${g} 를 통과하면 안 된다: ${r.message}`);
    assert.equal(r.stopped_reason, "review_receipt_insufficient", `${m}: ${r.message}`);
  }
  n++; console.log("ok - RPL-471 우회: 임의 이름에 계열 단어만 붙인 것과 계열 모호 이름은 legacy 에서 차단된다");
}

// ---- 12. RPL-495: 저장소별 통합 브랜치(oh-my-ai는 정책 목록, 그 밖은 dev)로 가는 PR 에서만 강도 미확인(UNKNOWN) 영수증을 허용한다 ----
// 그 밖의 조건(고정 HEAD MERGE_READY, SHA 고정, 검수자 모델 판정)은 그대로다. main·다른 저장소의 master 승격은 UNKNOWN 을 거부한다.
{
  const OTHER_REPO = "ranikun-labs/finance-harness-fe";
  // 기본 등급은 low(표의 기준 행). gate 가 필요한 행은 grade 를 명시한다.
  const unknownLegacy = (o = {}) => good({
    grade: "low", reviewer_model: "claude-opus-4", reviewer_effort: "medium",
    reviewer_effort_requested: "medium", reviewer_effort_effective: "UNKNOWN", effort_evidence: "requested_only", ...o,
  });
  // RPL-526 R3: base 가 주어진 판정은 PR 사실(HEAD·Base 이름·Base SHA)을 대조한다. 이 테스트는 같은 base 의 고정 사실(문서만 변경)을 주입한다.
  const verifyWithBase = (base, sha = SHA, repo = REPO) => {
    const opts = { repo, pr: PR, sha, env, root: ROOT };
    if (base !== undefined) {
      opts.base = base;
      opts.baseSha = "4".repeat(40);
      opts.prFacts = () => ({ headSha: sha, baseRef: base, baseSha: "4".repeat(40), files: ["docs/context/x.md"], prAuthor: "ai-writer" });
    }
    return verifyReviewReceipt(opts);
  };

  // (a) oh-my-ai(REPO)의 master 대상은 허용한다(신뢰 기준 정책 기준).
  clearReceipts(); writeBoundReceipt(unknownLegacy(), { root: ROOT });
  let r = verifyWithBase("master");
  assert.equal(r.ok, true, `oh-my-ai master 대상 UNKNOWN 은 통과해야 한다: ${r.message}`);
  n++; console.log("ok - RPL-495 (a): oh-my-ai 의 master 대상이면 강도 미확인(UNKNOWN) 영수증을 허용한다");

  // (a0) 허용 사유 표시: 통과한 UNKNOWN 판정에는 "UNKNOWN 허용 사유: dev+low(RPL-495)"가 붙는다.
  // RPL-544 P2 기대값 변경: 이 기록은 요청 강도(low)가 적격이라 requested-eligible 로 통과한다(UNKNOWN 완화 경로를 타지 않는다).
  // 따라서 UNKNOWN 허용 사유 줄 대신 판정 근거 라벨을 단언한다.
  assert.equal(r.evidence, "requested-eligible", `요청 적격 근거 라벨이 없다: ${r.evidence}`);
  n++; console.log("ok - RPL-495 (a0, RPL-544 P2): 요청 적격으로 통과한 UNKNOWN 판정은 requested-eligible 근거 라벨을 단다");

  // (a1) 표 행: master + gate + UNKNOWN 은 거부한다(gate 는 완화 대상이 아니다).
  clearReceipts(); writeBoundReceipt(unknownLegacy({ grade: "gate" }), { root: ROOT });
  // RPL-544 P2 기대값 변경(Owner 확인 대상 정책 변화): 요청 강도 medium 은 이 opus 모델에서 gate 적격이므로 요청 적격으로 통과한다.
  // RPL-495 의 "gate 는 UNKNOWN 완화 대상 아님" 표 행은 관측 UNKNOWN 완화 경로에 대한 것이었다. P2 는 요청 강도 적격 경로를 쓴다.
  // 요청 강도는 기록자가 적은 값이다(신뢰 한계 1: 요청값 입력은 검증되지 않는다). Owner 가 이 판정 변화를 확인해야 한다.
  r = verifyWithBase("master");
  assert.equal(r.ok, true, `요청 적격이면 master 대상 gate UNKNOWN 도 통과한다(P2): ${r.message}`);
  assert.equal(r.evidence, "requested-eligible");
  n++; console.log("ok - RPL-495 (a1, RPL-544 P2): master 대상 gate UNKNOWN 은 요청 강도가 적격이면 requested-eligible 로 통과한다(Owner 확인 대상으로 보고)");

  // (a2) oh-my-ai 의 dev 대상 허용은 신뢰 정책이 정한다(RPL-499). 정책을 명시 파일로 읽어(trust:"file") 원격 정책 내용에 기대지 않는다.
  //      (1) master 만 주면 dev 대상 UNKNOWN 은 거부한다.
  //      (2) dev 를 넣으면 dev 대상 low UNKNOWN 은 허용한다.
  //      (3) main 은 정책에 넣어도 승격이라 거부한다.
  //      (4) high·gate 는 정책과 무관하게 STRICT 라서 dev 대상이어도 거부한다.
  const withBranchPolicy = (base, branchPolicy) => verifyBased({ repo: REPO, pr: PR, sha: SHA, env, root: ROOT, base, branchPolicy });
  // (1) master 만 주는 정책
  clearReceipts(); writeBoundReceipt(unknownLegacy(), { root: ROOT });
  const masterOnlyPolicy = join(stateHome, "rpl264-a2-master-only.json");
  writeFileSync(masterOnlyPolicy, JSON.stringify({ version: 2, integration_branches: { default: ["dev"], repos: { [REPO]: ["master"] } } }));
  r = withBranchPolicy("dev", RR.loadBranchPolicy(masterOnlyPolicy, { trust: "file" }));
  assert.equal(r.ok, false, "정책이 master 만 주면 dev 대상 UNKNOWN 은 거부해야 한다");
  // RPL-495 후속: 통합 브랜치가 아닌 base 는 base 검사에서 먼저 막힌다(Owner 확인 대상 사유).
  assert.equal(r.stopped_reason, "review_receipt_insufficient", r.message);
  assert.match(r.message, /Owner 확인 대상/);
  // (2) dev 를 포함한 정책
  const devPolicyFile = join(stateHome, "rpl499-a2-master-dev.json");
  writeFileSync(devPolicyFile, JSON.stringify({ version: 2, integration_branches: { default: ["dev"], repos: { [REPO]: ["master", "dev"] } } }));
  const devPolicy = RR.loadBranchPolicy(devPolicyFile, { trust: "file" });
  clearReceipts(); writeBoundReceipt(unknownLegacy(), { root: ROOT });
  r = withBranchPolicy("dev", devPolicy);
  assert.equal(r.ok, true, `정책에 dev 가 있으면 oh-my-ai 의 dev 대상 low UNKNOWN 은 허용해야 한다: ${r.message}`);
  // (3) main 을 정책에 넣어도 승격 대상은 거부한다
  const mainPolicyFile = join(stateHome, "rpl499-a2-with-main.json");
  writeFileSync(mainPolicyFile, JSON.stringify({ version: 2, integration_branches: { default: ["dev"], repos: { [REPO]: ["master", "dev", "main"] } } }));
  clearReceipts(); writeBoundReceipt(unknownLegacy(), { root: ROOT });
  r = withBranchPolicy("main", RR.loadBranchPolicy(mainPolicyFile, { trust: "file" }));
  assert.equal(r.ok, false, "main 은 정책 파일에 넣어도 승격이라 UNKNOWN 을 거부해야 한다");
  // (4) high·gate 는 dev 대상이어도 STRICT 로 거부한다
  // RPL-544 P2 기대값 변경(Owner 확인 대상): UNKNOWN 완화(RPL-495)는 여전히 low 한정이다.
  // 그러나 요청 강도가 그 등급에 적격이면(gate: opus medium) P2 요청 적격 경로로 통과한다. high 는 이 모델에서 적격이 아니라 막힌다.
  clearReceipts(); writeBoundReceipt(unknownLegacy({ grade: "high" }), { root: ROOT });
  r = withBranchPolicy("dev", devPolicy);
  assert.equal(r.ok, false, "dev 대상이라도 high 등급 요청 강도 미달은 거부해야 한다");
  assert.equal(r.stopped_reason, "review_receipt_insufficient", r.message);
  clearReceipts(); writeBoundReceipt(unknownLegacy({ grade: "gate" }), { root: ROOT });
  r = withBranchPolicy("dev", devPolicy);
  assert.equal(r.ok, true, `요청 적격 gate 는 dev 대상이라도 통과한다(P2, Owner 확인 대상): ${r.message}`);
  assert.equal(r.evidence, "requested-eligible");
  n++; console.log("ok - RPL-495 (a2)/RPL-499·RPL-544 P2: 정책이 dev 를 줘야 dev 대상 low UNKNOWN 을 허용하고, main 은 거부하며, high 는 요청 미달로 거부하고 gate 는 요청 적격으로 통과한다");

  // (b) main(승격)·그 밖의 브랜치·base 를 알 수 없음이면 거부한다(fail-closed). 표 행: main + low + UNKNOWN 은 거부.
  for (const base of ["main", "release"]) {
    clearReceipts(); writeBoundReceipt(unknownLegacy(), { root: ROOT });
    r = verifyWithBase(base);
    assert.equal(r.ok, false, `base ${base} 의 UNKNOWN 영수증은 거부해야 한다: ${r.evidence} ${r.stopped_reason} ${r.message}`);
    // 명시한 비통합 base 는 base 검사(insufficient)에서 막힌다.
    assert.ok(["review_receipt_insufficient", "review_receipt_evidence_insufficient"].includes(r.stopped_reason), r.message);
  }
  // RPL-544 P2 기대값 변경: base 를 모르는 진단 호출(mergeIntent 없음)은 요청 적격 판정까지 가서 requested-eligible 로 나올 수 있다.
  // 병합 판정은 base 없이 거부한다(mergeIntent 필수 fail-closed). 진단 결과는 병합 허가가 아니다.
  clearReceipts(); writeBoundReceipt(unknownLegacy(), { root: ROOT });
  r = verifyReviewReceipt({ repo: REPO, pr: PR, sha: SHA, env, root: ROOT, mergeIntent: true });
  assert.equal(r.ok, false, "병합 판정은 base 가 없으면 거부해야 한다");
  assert.equal(r.stopped_reason, "review_receipt_invalid", r.message);
  n++; console.log("ok - RPL-495 (b, RPL-544 P2): base 가 main·그 밖의 브랜치이면 UNKNOWN 을 거부하고, 병합 판정은 base 없으면 거부한다");

  // (c) 고정 HEAD 가 MERGE_READY 가 아니면 master 대상이어도 거부한다(사유는 rejected).
  clearReceipts(); writeBoundReceipt(unknownLegacy({ verdict: "CHANGES_REQUESTED", findings: { blocker: 0, major: 1, minor: 0 } }), { root: ROOT });
  r = verifyWithBase("master");
  assert.equal(r.ok, false, "MERGE_READY 가 아니면 UNKNOWN 이어도 거부해야 한다");
  assert.equal(r.stopped_reason, "review_receipt_rejected", r.message);
  n++; console.log("ok - RPL-495 (c): MERGE_READY 가 아니면 master 대상이어도 UNKNOWN 을 거부한다(사유 rejected)");

  // (d) 검수 HEAD 와 병합 요청 SHA 가 다르면 master 대상이어도 거부한다.
  clearReceipts(); writeBoundReceipt(unknownLegacy(), { root: ROOT });
  r = verifyWithBase("master", OTHER);
  assert.equal(r.ok, false, "SHA 가 다르면 UNKNOWN 이어도 거부해야 한다");
  assert.equal(r.stopped_reason, "review_receipt_mismatch", r.message);
  n++; console.log("ok - RPL-495 (d): 검수 HEAD 와 SHA 가 다르면 master 대상이어도 거부한다");

  // (f) 다른 저장소: 그 저장소의 dev 는 허용, master 승격은 거부한다(oh-my-ai 의 master 완화가 번지지 않는다).
  clearReceipts(); writeBoundReceipt(unknownLegacy({ repo: OTHER_REPO }), { root: ROOT });
  r = verifyWithBase("master", SHA, OTHER_REPO);
  assert.equal(r.ok, false, "다른 저장소의 master(승격) 대상 UNKNOWN 은 거부해야 한다");
  assert.equal(r.stopped_reason, "review_receipt_insufficient", r.message); // RPL-495 후속: 비통합 base 는 base 검사에서 막힌다
  clearReceipts(); writeBoundReceipt(unknownLegacy({ repo: OTHER_REPO }), { root: ROOT });
  r = verifyWithBase("dev", SHA, OTHER_REPO);
  assert.equal(r.ok, true, `다른 저장소의 dev 대상 UNKNOWN 은 허용해야 한다: ${r.message}`);
  n++; console.log("ok - RPL-495 (f): 다른 저장소는 dev 대상만 허용하고 master 승격은 거부한다");

  // (g) 훅: base 는 필요할 때만 조회한다. oh-my-ai 는 master 허용, main 차단, 조회 실패 차단.
  clearReceipts(); writeBoundReceipt(unknownLegacy(), { root: ROOT });
  const hookWith = (resolveBase) => evaluateMergeReceiptGuard({ tool_name: "Bash", tool_input: { command: apiMerge(SHA) }, cwd: "/tmp" }, env, { resolveBase, resolveBaseSha: () => HOOK_SHA_BASE, prFacts: () => ({ headSha: SHA, baseRef: resolveBase(), baseSha: HOOK_SHA_BASE, files: ["docs/context/x.md"], prAuthor: "ai-writer" }) });
  assert.equal(hookWith(() => "master"), null, "훅: oh-my-ai master 대상 low UNKNOWN 은 허용");
  assert.notEqual(hookWith(() => "main"), null, "훅: main 대상 UNKNOWN 은 차단");
  assert.notEqual(hookWith(() => null), null, "훅: base 조회 실패(null)면 차단");
  clearReceipts(); writeBoundReceipt(unknownLegacy({ grade: "gate" }), { root: ROOT });
  // RPL-544 P2 기대값 변경(Owner 확인 대상, a1 과 같은 판정): 요청 강도 medium 이 gate 적격이면 훅도 요청 적격으로 허용한다.
  assert.equal(hookWith(() => "master"), null, "훅: master 대상 gate 등급 UNKNOWN 은 요청 적격이면 허용(P2)");
  // RPL-495 후속: 관측 강도 영수증도 base 를 조회하고, main 이면 영수증이 맞아도 거부한다.
  clearReceipts(); writeBoundReceipt(good({ grade: "gate" }), { root: ROOT });
  let asked = false;
  assert.notEqual(hookWith(() => { asked = true; return "main"; }), null, "관측 강도 영수증이라도 main 대상은 거부");
  assert.equal(asked, true, "모든 병합 대상은 base 를 조회한다");
  n++; console.log("ok - RPL-495 (g): 훅은 base 를 조회해 master 만 통과시키고 main·조회 실패는 영수증과 무관하게 거부한다");
}

// ---- 13. RPL-495 MAJOR-1: 완화(UNKNOWN)여도 비공개 정책의 모델 등급 상한을 넘을 수 없다 ----
{
  const CAP = { provider: "openai", family: "fam-cap", version: "1", id: "prov-cap-m9", enabled: true,
    efforts: { low: true, medium: true, high: true, xhigh: true, max: true }, modes: { standard: true, fast: false } };
  const OK = { provider: "openai", family: "fam-ok", version: "1", id: "prov-ok-m10", enabled: true,
    efforts: { low: true, medium: true, high: true, xhigh: true, max: true }, modes: { standard: true, fast: false } };
  const allEfforts = (model, grade) => ["low", "medium", "high", "xhigh", "max"].map((effort) => ({ provider: "openai", model, effort, _grade: grade }))
    .map(({ _grade, ...t }) => t);
  // prov-cap-m9 은 모든 강도에서 low 까지만 허용되는 상한 모델이다.
  const grades = {
    low: [...allEfforts("prov-cap-m9"), ...allEfforts("prov-ok-m10")],
    gate: [...allEfforts("prov-ok-m10")],
    expert: [...allEfforts("prov-ok-m10")],
  };
  const e = privEnvWith(privPolicy({ models: [...PRIV_MODELS, CAP, OK], review_grades: grades }), "rpl495-cap");
  const unk = (model, grade) => good({
    grade, reviewer_provider: "codex", reviewer_model: model, reviewer_effort: "high",
    reviewer_effort_requested: "high", reviewer_effort_effective: "UNKNOWN", effort_evidence: "requested_only", ...codexRunnerBound,
  });
  const verifyAt = (base, env2 = e) => verifyBased({ repo: REPO, pr: PR, sha: SHA, env: env2, root: ROOT, base });

  // (1) 상한 모델 + expert 영수증 + UNKNOWN + dev 계열(oh-my-ai는 master) → 거부. 완화가 등급 상한을 넘지 못한다.
  clearReceipts(); writeBoundReceipt(unk("prov-cap-m9", "expert"), { root: ROOT });
  let r = verifyAt("master");
  assert.equal(r.ok, false, `상한 모델(low)로 expert 를 통과하면 안 된다: ${r.message}`);
  // RPL-544 P2 사유 변경: 요청 강도(high)가 이 상한 모델의 expert 적격이 아니므로 등급 미달(insufficient)로 막힌다. 차단 자체는 그대로다.
  assert.equal(r.stopped_reason, "review_receipt_insufficient", r.message);
  n++; console.log("ok - RPL-495 MAJOR-1: 완화 상태에서도 모델 등급 상한(low)을 넘는 expert 영수증은 거부한다");

  // (2) 같은 상한 모델이 low 영수증이면 통과한다(상한 이내).
  clearReceipts(); writeBoundReceipt(unk("prov-cap-m9", "low"), { root: ROOT });
  r = verifyAt("master");
  assert.equal(r.ok, true, `상한 이내(low)의 UNKNOWN 은 통과해야 한다: ${r.message}`);
  n++; console.log("ok - RPL-495 MAJOR-1: 상한 이내 등급(low)의 UNKNOWN 은 완화 대상에서 통과한다");

  // (3) 상한 없는 모델이 expert 영수증이면 통과한다. 완화(dev+low)가 아니라 RPL-460 정책 증명 경로(모든 켜진 강도가 expert 이상)로 통과한다.
  clearReceipts(); writeBoundReceipt(unk("prov-ok-m10", "expert"), { root: ROOT });
  r = verifyAt("master");
  assert.equal(r.ok, true, `상한 없는 모델의 expert UNKNOWN 은 통과해야 한다: ${r.message}`);
  n++; console.log("ok - RPL-495 MAJOR-1: 상한 없는 모델의 expert UNKNOWN 은 정책 증명 경로로 master 대상에서 통과한다");
}

// ---- 14. RPL-495 후속: 통합 브랜치가 아닌 base(main 승격 포함)와 rebase 가 아닌 통합 병합은 영수증과 무관하게 거부한다 ----
{
  const OWNER = /Owner 확인 대상/;
  const denied = (out) => out?.hookSpecificOutput?.permissionDecision === "deny";
  // (1) 관측 강도 영수증이 맞아도 base=main 이면 거부한다(승격은 Owner 확인 대상).
  clearReceipts(); putReceipt();
  let r = verifyBased({ repo: REPO, pr: PR, sha: SHA, env, root: ROOT, base: "main" });
  assert.equal(r.ok, false, "main 대상은 관측 강도 영수증이 있어도 거부해야 한다");
  assert.equal(r.stopped_reason, "review_receipt_insufficient", r.message);
  assert.match(r.message, OWNER);
  // (2) base 를 알 수 없으면(null) 거부한다.
  r = verifyBased({ repo: REPO, pr: PR, sha: SHA, env, root: ROOT, base: null });
  assert.equal(r.ok, false, "base 를 알 수 없으면 거부해야 한다");
  assert.match(r.message, OWNER);
  // (3) base=master + 정상 영수증 → 통과(검증 단계).
  r = verifyBased({ repo: REPO, pr: PR, sha: SHA, env, root: ROOT, base: "master" });
  assert.equal(r.ok, true, `통합 브랜치 + 정상 영수증은 통과해야 한다: ${r.message}`);
  n++; console.log("ok - RPL-495 후속 (1-3): 검증 단계는 main·base 미확인을 거부하고, master + 정상 영수증은 통과시킨다");

  // (4) 훅: base=main 이면 영수증이 맞아도 거부한다. 사유에 Owner 확인 문구가 있다.
  HOOK_BASE = "main";
  let out = hook(apiMerge(SHA));
  assert.equal(denied(out), true, "훅: main 대상 병합은 거부해야 한다");
  assert.match(reasonOf(out), OWNER);
  // (5) 훅: base 조회 실패(null)면 거부한다.
  HOOK_BASE = null;
  out = hook(apiMerge(SHA));
  assert.equal(denied(out), true, "훅: base 조회 실패면 거부해야 한다");
  // (6) 훅: release 등 그 밖의 비통합 브랜치도 거부한다.
  HOOK_BASE = "release";
  assert.equal(denied(hook(apiMerge(SHA))), true, "훅: 비통합 브랜치(release)는 거부해야 한다");
  n++; console.log("ok - RPL-495 후속 (4-6): 훅은 main·base 조회 실패·그 밖의 브랜치를 영수증과 무관하게 거부한다");

  // (7) 훅: 통합 브랜치(master)라도 merge_method 가 merge·squash 이거나 생략이면 거부한다.
  HOOK_BASE = "master";
  out = hook(apiMerge(SHA).replace("merge_method=rebase", "merge_method=merge"));
  assert.equal(denied(out), true, "merge_method=merge 는 거부해야 한다");
  assert.match(reasonOf(out), /rebase/);
  assert.equal(denied(hook(apiMerge(SHA).replace("merge_method=rebase", "merge_method=squash"))), true, "merge_method=squash 는 거부해야 한다");
  assert.equal(denied(hook(`gh api -X PUT repos/${REPO}/pulls/${PR}/merge -f sha=${SHA}`)), true, "merge_method 생략은 거부해야 한다");
  n++; console.log("ok - RPL-495 후속 (7): 통합 브랜치 병합도 merge_method=rebase 가 아니면(merge·squash·생략) 거부한다");

  // (8) 훅: base=master + rebase + 정상 영수증 → 허용. gh pr merge 는 --rebase 플래그를 같은 규칙으로 본다.
  assert.equal(hook(apiMerge(SHA)), null, "통합 브랜치 + rebase + 정상 영수증은 허용해야 한다");
  assert.equal(hook(`gh pr merge ${PR} -R ${REPO} --rebase --match-head-commit ${SHA}`), null);
  assert.equal(denied(hook(`gh pr merge ${PR} -R ${REPO} --squash --match-head-commit ${SHA}`)), true, "gh pr merge --squash 는 거부해야 한다");
  HOOK_BASE = "main";
  assert.equal(denied(hook(`gh pr merge ${PR} -R ${REPO} --rebase --match-head-commit ${SHA}`)), true, "gh pr merge --rebase 라도 main 이면 거부해야 한다");
  HOOK_BASE = "master";
  n++; console.log("ok - RPL-495 후속 (8): master + rebase + 정상 영수증만 허용하고, gh pr merge 플래그도 같은 규칙을 따른다");
}

// ---- 15. RPL-511: 통합 브랜치·병합 방식은 정책 파일에서 읽는다. 안전 계약(main 금지·목록 밖 거부·SHA·미지정 거부)은 코드에 남는다 ----
{
  const basePolicy = JSON.parse(readFileSync(DEFAULT_POLICY_PATH, "utf8"));
  // 키 값을 바꾼 임시 정책 파일을 만든다. value 가 undefined 이면 키를 뺀다.
  const policyWith = (name, patch) => {
    const next = { ...basePolicy };
    for (const [k, v] of Object.entries(patch)) {
      if (v === undefined) delete next[k];
      else next[k] = v;
    }
    const file = join(stateHome, `rpl511-${name}.json`);
    writeFileSync(file, JSON.stringify(next));
    return file;
  };
  const OWNER = /Owner 확인 대상/;
  const verifyAt = (policyPath, base) => verifyBased({ repo: REPO, pr: PR, sha: SHA, env, root: ROOT, base, policyPath });
  const denied = (out) => out?.hookSpecificOutput?.permissionDecision === "deny";
  clearReceipts(); putReceipt();

  // (1) 정책이 통합 브랜치를 develop 으로 지정하면 develop 은 허용하고 dev 는 거부한다.
  const devPolicy = policyWith("develop", { integration_branches: { default: ["develop"] } });
  assert.equal(verifyAt(devPolicy, "develop").ok, true, "정책이 develop 을 지정하면 develop 대상은 통과해야 한다");
  const devRejected = verifyAt(devPolicy, "dev");
  assert.equal(devRejected.ok, false, "정책에서 빠진 dev 대상은 거부해야 한다");
  assert.match(devRejected.message, OWNER);
  n++; console.log("ok - RPL-511 (1): 정책의 통합 브랜치(develop)는 허용하고 목록에서 빠진 dev 는 거부한다");

  // (2) main 을 통합 브랜치로 지정하면 무시하고 기본값을 쓴다(경고). main 대상은 거부한다.
  const mainPolicy = policyWith("main", { integration_branches: { default: ["main"] } });
  const bpMain = RR.loadBranchPolicy(mainPolicy);
  assert.equal(bpMain.integration.default.includes("main"), false, "main 은 통합 브랜치가 될 수 없다");
  assert.equal(bpMain.sources.integration, "default", "main 지정은 기본값으로 돌아간다");
  assert.equal(bpMain.warnings.length, 1, `main 지정은 정책 오류로 경고해야 한다: ${JSON.stringify(bpMain.warnings)}`);
  const mainRejected = verifyAt(mainPolicy, "main");
  assert.equal(mainRejected.ok, false, "main 대상은 정책이 지정해도 거부해야 한다");
  assert.match(mainRejected.message, OWNER);
  n++; console.log("ok - RPL-511 (2): main 을 통합 브랜치로 지정하면 무시되고 기본값으로 돌아가 main 은 거부된다");

  // (3) 키가 없으면 기본값(경고 없음). 형식이 틀리면 기본값 + 경고. 빈 목록은 허용으로 바뀌지 않는다.
  const none = RR.loadBranchPolicy(policyWith("none", { integration_branches: undefined }));
  assert.deepEqual(none.integration.default, ["dev"]);
  // RPL-264: 정책 파일이 없을 때의 기본값은 dev 를 포함한다(정책 파일 자체도 dev 를 쓴다). 신뢰 기준 실패는 아래 fail-safe 에서 master 만 남긴다.
  assert.deepEqual(none.integration.repos, { "ranikun-labs/oh-my-ai": ["master", "dev"] });
  assert.equal(none.sources.integration, "default");
  assert.deepEqual(none.warnings, []);
  const bad = RR.loadBranchPolicy(policyWith("bad", { integration_branches: "dev" }));
  assert.equal(bad.sources.integration, "default");
  assert.deepEqual(bad.integration.default, ["dev"]);
  assert.equal(bad.warnings.length, 1);
  const empty = RR.loadBranchPolicy(policyWith("empty", { integration_branches: { default: [] } }));
  assert.deepEqual(empty.integration.default, ["dev"], "빈 목록은 허용 목록이 아니라 기본값으로 돌아간다");
  assert.equal(empty.warnings.length, 1);
  n++; console.log("ok - RPL-511 (3): 키가 없으면 기본값, 형식이 틀리거나 빈 목록이면 기본값과 경고를 쓴다");

  // (4) merge_methods 를 squash 로 지정해도 넓어지지 않는다. 경고하고 rebase 로 둔다: squash 는 거부, rebase 는 허용.
  const squashPolicy = policyWith("squash", { merge_methods: { integration: "squash" } });
  const hookWithPolicy = (command) => evaluateMergeReceiptGuard({ tool_name: "Bash", tool_input: { command }, cwd: "/tmp" }, env, { policyPath: squashPolicy, resolveBase: () => "master", resolveBaseSha: () => HOOK_SHA_BASE, prFacts: HOOK_FACTS });
  assert.equal(denied(hookWithPolicy(apiMerge(SHA).replace("merge_method=rebase", "merge_method=squash"))), true, "정책이 squash 를 줘도 squash 병합은 거부해야 한다");
  assert.equal(hookWithPolicy(apiMerge(SHA)), null, "정책이 squash 를 줘도 rebase 병합은 허용한다(rebase 로 고정)");
  assert.equal(RR.loadBranchPolicy(squashPolicy).warnings.length, 1, "squash 지정은 경고해야 한다");
  n++; console.log("ok - RPL-511 (4): merge_methods=squash 는 경고 후 rebase 로 처리해 squash 를 거부한다");

  // (4b) 어떤 정책 값도 더 넓은 병합 권한이 되지 않는다: squash·merge·오타·비문자열은 모두 rebase 로 떨어지고 그 밖의 방식은 거부된다.
  for (const bad of ["squash", "merge", "fast-forward", "REBASE", "", 1, null, ["rebase"]]) {
    const p = policyWith(`wide-${String(bad).replace(/\W/g, "_") || "empty"}`, { merge_methods: { integration: bad } });
    const bp = RR.loadBranchPolicy(p);
    assert.equal(bp.mergeMethod, "rebase", `정책 값 ${JSON.stringify(bad)} 은 rebase 로 떨어져야 한다`);
    const hookBad = evaluateMergeReceiptGuard({ tool_name: "Bash", tool_input: { command: apiMerge(SHA).replace("merge_method=rebase", "merge_method=merge") }, cwd: "/tmp" }, env, { policyPath: p, resolveBase: () => "master" });
    assert.equal(denied(hookBad), true, `정책 값 ${JSON.stringify(bad)} 아래에서도 merge 방식은 거부해야 한다`);
  }
  // 키 자체가 없으면 기본값이고 경고는 없다(호환).
  const noMergeKey = RR.loadBranchPolicy(policyWith("no-merge-key", { merge_methods: undefined }));
  assert.equal(noMergeKey.mergeMethod, "rebase");
  assert.deepEqual(noMergeKey.warnings, []);
  n++; console.log("ok - RPL-511 (4b): 어떤 정책 값도 rebase 보다 넓은 병합 권한이 되지 않는다(squash·merge·오타·비문자열 모두 rebase, 키 없음은 경고 없음)");

  // (5) 알 수 없는 병합 방식은 rebase 기본값으로 돌아가고 경고한다. 실제 정책 파일은 rebase·정책 파일 출처다.
  const badMerge = RR.loadBranchPolicy(policyWith("badmerge", { merge_methods: { integration: "fast-forward" } }));
  assert.equal(badMerge.mergeMethod, "rebase");
  assert.equal(badMerge.sources.mergeMethod, "default");
  assert.equal(badMerge.warnings.length, 1);
  const real = RR.loadBranchPolicy(DEFAULT_POLICY_PATH);
  assert.equal(real.mergeMethod, "rebase");
  assert.equal(real.sources.mergeMethod, "policy-file");
  assert.equal(real.sources.integration, "policy-file");
  assert.deepEqual(real.warnings, []);
  n++; console.log("ok - RPL-511 (5): 잘못된 병합 방식은 rebase 로 돌아가고 경고하며, 실제 정책 파일은 정책 파일 출처로 읽힌다");

  // (6) 안전 계약: 통합 브랜치 목록에 있어도 main 승격 base 는 영수증이 맞으면 거부한다(정책과 무관).
  const squashMainRejected = evaluateMergeReceiptGuard({ tool_name: "Bash", tool_input: { command: apiMerge(SHA).replace("merge_method=rebase", "merge_method=squash") }, cwd: "/tmp" }, env, { policyPath: squashPolicy, resolveBase: () => "main" });
  assert.equal(denied(squashMainRejected), true, "squash 정책이라도 main 승격은 거부해야 한다");
  assert.match(reasonOf(squashMainRejected), OWNER);
  n++; console.log("ok - RPL-511 (6): 병합 방식을 바꿔도 main 승격은 거부한다");
}

// ---- 16. RPL-511 #417 후속: 정책은 승격 이름을 통합 브랜치로 넣을 수 없고, 병합 판정은 신뢰 기준(origin/dev)의 정책을 쓴다 ----
{
  const OWNER = /Owner 확인 대상/;
  const denied = (out) => out?.hookSpecificOutput?.permissionDecision === "deny";
  const basePolicy16 = JSON.parse(readFileSync(DEFAULT_POLICY_PATH, "utf8"));
  const polFor = (name, integration) => {
    const file = join(stateHome, `rpl511-16-${name}.json`);
    writeFileSync(file, JSON.stringify({ ...basePolicy16, integration_branches: integration }));
    return file;
  };

  // (a) 승격 이름(main·master·release*·prod*·production*)은 정책 기본 목록에 넣어도 기준 값으로 되돌아가고 경고한다.
  for (const bad of ["master", "main", "MAIN", "Master", "release/1", "release-2", "production", "prod-eu"]) {
    const bp = RR.loadBranchPolicy(polFor(`promo-${bad.replace(/\W/g, "_")}`, { default: [bad] }));
    assert.deepEqual(bp.integration.default, ["dev"], `승격 이름 ${bad} 은 정책 기본 목록에 넣을 수 없다`);
    assert.equal(bp.sources.integration, "default", bad);
    assert.equal(bp.warnings.length, 1, `${bad}: 경고 1건이어야 한다`);
  }
  n++; console.log("ok - RPL-511 #417 (a): 승격 이름(main·master·release*·prod*·production*)을 정책 기본 목록에 넣으면 기준 값으로 되돌아가고 경고한다");

  // (b) 다른 저장소의 master 지정은 거부·경고. oh-my-ai 의 master 는 기준 표 안이라 정책에 있어도 허용된다(기존 계약).
  const otherMaster = RR.loadBranchPolicy(polFor("other-master", { default: ["dev"], repos: { "acme/app": ["master"] } }));
  assert.equal(otherMaster.sources.integration, "default");
  assert.equal(otherMaster.warnings.length, 1);
  const ohMaster = RR.loadBranchPolicy(polFor("oh-master", { default: ["dev"], repos: { [REPO]: ["master", "develop"] } }));
  assert.equal(ohMaster.sources.integration, "policy-file");
  assert.deepEqual(ohMaster.warnings, []);
  assert.equal(RR.isIntegrationBase("acme/app", "master", ohMaster), false, "다른 저장소의 master 는 통합 브랜치가 아니다");
  assert.equal(RR.isIntegrationBase(REPO, "master", ohMaster), true, "oh-my-ai 의 master 는 기존 계약대로 통합 브랜치다");
  assert.equal(RR.isIntegrationBase(REPO, "release/1", ohMaster), false);
  assert.equal(RR.isIntegrationBase(REPO, "main", ohMaster), false);
  n++; console.log("ok - RPL-511 #417 (b): 다른 저장소의 master 지정은 거부·경고하고, oh-my-ai 의 master 만 기존 계약으로 허용된다");

  // (c) 신뢰 기준: 작업 트리(PR head)의 정책 수정은 origin/dev 버전으로 무시된다. 실제 git 저장소로 확인한다.
  const gitDir = mkdtempSync(join(stateHome, "trust-"));
  const gitIn = (args) => execFileSync("git", ["-C", gitDir, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  gitIn(["init", "-q", "-b", "master"]);
  const trustFile = join(gitDir, "config", "review-policy.json");
  mkdirSync(join(gitDir, "config"), { recursive: true });
  writeFileSync(trustFile, JSON.stringify(basePolicy16, null, 2));
  gitIn(["add", "-A"]);
  gitIn(["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "base policy"]);
  gitIn(["update-ref", "refs/remotes/origin/dev", "HEAD"]);
  // PR head 가정: 작업 트리에서만 정책을 고쳐 develop 과 squash 를 넣는다(커밋하지 않는다).
  writeFileSync(trustFile, JSON.stringify({ ...basePolicy16, integration_branches: { default: ["develop"] }, merge_methods: { integration: "squash" } }, null, 2));
  const trusted = RR.loadBranchPolicy(trustFile, { trust: "base-ref" });
  assert.equal(trusted.trust, "origin/dev");
  assert.deepEqual(trusted.integration.default, ["dev"], "신뢰 기준은 작업 트리의 develop 수정을 무시해야 한다");
  assert.equal(trusted.mergeMethod, "rebase");
  assert.deepEqual(trusted.warnings, []);
  const working = RR.loadBranchPolicy(trustFile, { trust: "file" });
  assert.deepEqual(working.integration.default, ["develop"], "작업 트리 읽기는 수정본을 본다(진단용)");
  // 훅 경로: 신뢰 기준이면 develop 대상은 거부(Owner 확인). 작업 트리 값이면 develop 이 통과해 다음 검사(영수증)로 간다.
  clearReceipts();
  const hookTrust = (policyTrust) => evaluateMergeReceiptGuard({ tool_name: "Bash", tool_input: { command: apiMerge(SHA) }, cwd: "/tmp" }, env, { policyPath: trustFile, policyTrust, resolveBase: () => "develop" });
  assert.match(reasonOf(hookTrust("base-ref")), OWNER, "신뢰 기준에서는 develop 이 통합 브랜치가 아니다");
  assert.doesNotMatch(reasonOf(hookTrust("file")), OWNER, "작업 트리 값(PR head 수정본)이면 develop 이 통과해 영수증 검사로 간다");
  n++; console.log("ok - RPL-511 #417 (c): 정책은 작업 트리(PR head)가 아니라 origin/dev 버전으로 판정한다. PR 이 정책을 고쳐도 병합 조건은 바뀌지 않는다");

  // (d) 일치: 훅·검증·pr-finish 의 기본 경로는 같은 활성 정책을 쓴다. 병합 방식 거부 사유도 같은 값을 말한다.
  const active = RR.loadActiveBranchPolicy();
  assert.equal(active.trust, "origin/dev");
  const squashOut = evaluateMergeReceiptGuard({ tool_name: "Bash", tool_input: { command: apiMerge(SHA).replace("merge_method=rebase", "merge_method=squash") }, cwd: "/tmp" }, env, { resolveBase: () => "master" });
  assert.equal(denied(squashOut), true);
  assert.match(reasonOf(squashOut), new RegExp(`merge_method=${active.mergeMethod}`), "훅 거부 사유는 활성 정책의 병합 방식을 말해야 한다");
  n++; console.log("ok - RPL-511 #417 (d): 훅·검증·pr-finish 기본 경로는 같은 활성 정책(신뢰 기준)을 쓴다");
}

// ---- 13. RPL-511: 별칭 정규화 + ADVISORY(low·standard) 미확인 모델·강도 경고 통과, 금지·정책 손상은 계속 차단 ----
// 가짜 ID(fx-*)만 쓴다. fx-haiku-9 는 비활성(금지), fx-sonnet-1·2 는 같은 별칭 대응이 둘이다(모호).
{
  const r511Eff = { low: true, medium: true, high: true, xhigh: false, max: false };
  const r511Models = [
    { provider: "anthropic", family: "fx-opus", version: "5", id: "fx-opus-5", enabled: true, efforts: r511Eff, modes: { standard: true, fast: false } },
    { provider: "anthropic", family: "fx-sonnet", version: "1", id: "fx-sonnet-1", enabled: true, efforts: r511Eff, modes: { standard: true, fast: false } },
    { provider: "anthropic", family: "fx-sonnet", version: "2", id: "fx-sonnet-2", enabled: true, efforts: r511Eff, modes: { standard: true, fast: false } },
    { provider: "anthropic", family: "fx-haiku", version: "9", id: "fx-haiku-9", enabled: false, efforts: r511Eff, modes: { standard: true, fast: false } },
  ];
  const r511Policy = privPolicy({
    models: r511Models,
    review_grades: {
      low: [{ provider: "anthropic", model: "fx-opus-5", effort: "low" }],
      standard: [{ provider: "anthropic", model: "fx-opus-5", effort: "medium" }],
      gate: [{ provider: "anthropic", model: "fx-opus-5", effort: "high" }],
    },
  });
  const r511Env = privEnvWith(r511Policy, "rpl511");
  const cfgBad = join(stateHome, "cfg-rpl511-bad");
  mkdirSync(join(cfgBad, "oh-my-ai"), { recursive: true });
  writeFileSync(join(cfgBad, "oh-my-ai", "model-policy.json"), "{not json");
  const badEnv = { ...env, XDG_CONFIG_HOME: cfgBad };
  // 강도 미확인(UNKNOWN) 영수증. 요청 강도는 medium 이 기본이다.
  const unk = (o = {}) => good({
    grade: "standard", reviewer_model: "claude-opus-4", reviewer_effort: "medium", reviewer_effort_requested: "medium",
    reviewer_effort_effective: "UNKNOWN", effort_evidence: "requested_only", ...o,
  });
  const vb = (e, base = "dev", sha = SHA) => verifyBased({ repo: REPO, pr: PR, sha, env: e, root: ROOT, base });
  const EVID = "review_receipt_evidence_insufficient";
  const put511 = (o) => { clearReceipts(); writeBoundReceipt(unk(o), { root: ROOT }); };
  const check511 = (name, fn) => { fn(); n++; console.log(`ok - ${name}`); };

  // 판정 표(입력 → 결과). 모든 케이스가 같은 fixture 정책·같은 base 규칙을 쓴다.
  // (1) #468 재현: opus 별칭 + standard + dev + 강도 UNKNOWN → 통과(경고). 정규화 전 코드에서는 EVID 로 실패한다(FAIL→PASS).
  check511("RPL-511 #468: opus 별칭 + standard + dev + 강도 UNKNOWN 은 경고와 함께 통과한다", () => {
    put511({ reviewer_model: "opus" });
    const r = vb(r511Env);
    assert.equal(r.ok, true, `통과해야 한다: ${r.message}`);
    assert.match(r.warning ?? "", /경고/, "ADVISORY 통과는 경고를 남겨야 한다");
  });
  // (2) 미등록 모델 + standard + dev + 요청 강도 medium → 차단(fail closed).
  // RPL-544 R2 M-01 (Owner 승인 B안, 2026-12-17): 요청 적격성(eligibilityEffort="requested") 경로에서는 정책에 없는 모델을
  // 관측 UNKNOWN 의 ADVISORY 완화로 통과시키지 않는다. 기대값 변경 이유: 요청값만으로 정책 밖 모델을 통과시키는 우회 경로였다.
  // 이 케이스는 병합 경로(요청 적격 경로)만 바뀐다. P2 가 적용되지 않는 기존 ADVISORY 경로(요청 적격 옵션 없는 checkReceipt, 서버 판정)는 그대로다.
  check511("RPL-511 (2, RPL-544 M-01): 미등록 모델 + standard + dev + 요청 강도 UNKNOWN 관측은 요청 적격 경로에서 fail closed 로 차단한다", () => {
    put511({ reviewer_model: "fx-unknown-7" });
    const r = vb(r511Env);
    assert.equal(r.ok, false, `차단해야 한다(Owner 승인 B안): ${r.message}`);
    assert.equal(r.stopped_reason, "review_receipt_insufficient", r.message);
  });
  // (3) enabled:false 모델(정식 ID) → standard 에서도 차단.
  check511("RPL-511: 비활성(enabled:false) 모델은 standard 에서도 차단한다", () => {
    put511({ reviewer_model: "fx-haiku-9" });
    const r = vb(r511Env);
    assert.equal(r.ok, false);
    // RPL-544 P2 사유 변경(결과 동일: 차단, 사유 코드만 변경): 요청 강도 경로에서는 관측 UNKNOWN 이어도 evidence 가 아니라 insufficient 로 막힌다(RPL-395 비활성 모델 반례와 같은 규칙).
    assert.equal(r.stopped_reason, "review_receipt_insufficient", r.message);
  });
  // (4) 별칭이 금지 모델로 정규화되는 경우 → 차단(저장된 원문 별칭을 check 경로에서 정규화).
  check511("RPL-511: 별칭(haiku)이 금지 모델(fx-haiku-9)로 정규화되면 차단한다", () => {
    put511({ reviewer_model: "haiku" });
    const r = vb(r511Env);
    assert.equal(r.ok, false, "별칭으로 금지 모델을 우회하면 안 된다");
    // RPL-544 P2 사유 변경(결과 동일: 차단, 사유 코드만 변경): (3) 과 같은 규칙으로 요청 강도 경로의 금지 모델은 insufficient 로 막힌다.
    assert.equal(r.stopped_reason, "review_receipt_insufficient", r.message);
  });
  // (5) 비활성 강도(xhigh 는 이 모델에서 false) → 차단.
  check511("RPL-511: 요청 강도가 모델에서 비활성(xhigh)이면 standard 여도 차단한다", () => {
    put511({ reviewer_model: "opus", reviewer_effort: "xhigh", reviewer_effort_requested: "xhigh" });
    const r = vb(r511Env);
    assert.equal(r.ok, false);
    // RPL-544 P2 사유 변경(결과 동일: 차단, class B): 요청 강도가 정책 밖이면 요청 강도 경로의 허용 목록 판정으로 insufficient 가 나온다.
    assert.equal(r.stopped_reason, "review_receipt_insufficient", r.message);
  });
  // (6) 정책 파일 손상 → 차단(legacy 로 넘기지 않는다, fail-closed).
  check511("RPL-511: 정책 파일이 손상되면 UNKNOWN 영수증도 정책 문제로 차단한다", () => {
    put511({ reviewer_model: "opus" });
    const r = vb(badEnv);
    assert.equal(r.ok, false);
    assert.equal(r.stopped_reason, "review_receipt_policy_invalid", r.message);
  });
  // (7) gate + 미등록 모델 또는 UNKNOWN → 차단(ADVISORY 완화는 low·standard 만).
  check511("RPL-511: gate 등급은 미등록 모델이나 UNKNOWN 이면 차단한다", () => {
    put511({ reviewer_model: "fx-unknown-7", grade: "gate" });
    const r = vb(r511Env);
    assert.equal(r.ok, false);
    // RPL-544 P2 사유 변경(결과 동일: 차단, class B): 요청 강도 경로에서 미등록 gate 는 허용 목록 판정으로 insufficient 로 막힌다.
    assert.equal(r.stopped_reason, "review_receipt_insufficient", r.message);
  });
  // (8) main 대상 → 차단(통합 브랜치가 아니다).
  check511("RPL-511: main 대상은 standard 의 UNKNOWN 이어도 차단한다", () => {
    put511({ reviewer_model: "opus" });
    const r = vb(r511Env, "main");
    assert.equal(r.ok, false);
    assert.equal(r.stopped_reason, RR.RECEIPT_REASON.insufficient, r.message);
  });
  // (9) 별칭이 모호하면(fx-sonnet-1·2) 정규화하지 않는다: 요청 식별 원문은 그대로, 근거는 UNKNOWN.
  check511("RPL-511: 대응이 2개인 별칭(sonnet)은 정규화하지 않고 UNKNOWN 근거를 남긴다", () => {
    const f = RR.recordModelFields("claude", "sonnet", r511Policy);
    assert.equal(f.reviewer_model, "sonnet", "모호한 별칭을 골라 정규화하면 안 된다");
    assert.equal(f.resolution, "UNKNOWN_AMBIGUOUS");
    const u = RR.recordModelFields("claude", "opus", r511Policy);
    assert.equal(u.reviewer_model, "fx-opus-5", "유일한 별칭은 정식 ID 로 정규화한다");
    assert.equal(u.resolution, "ALIAS");
  });
  // (10) 별칭 중 금지 모델이 섞인 모호한 별칭은 판정하지 않는다(우회 차단).
  check511("RPL-511: 모호한 별칭 중 금지(비활성) 모델이 섞이면 판정하지 않는다", () => {
    const mixed = { ...r511Policy, models: [...r511Models, { provider: "anthropic", family: "fx-haiku", version: "8", id: "fx-haiku-8", enabled: true, efforts: r511Eff, modes: { standard: true, fast: false } }] };
    const a = RR.resolveModelAlias(mixed, "anthropic", "haiku");
    assert.equal(a.status, "ambiguous");
    assert.equal(a.blocked, true, "금지 모델이 섞이면 blocked 여야 한다");
    put511({ reviewer_model: "haiku" });
    const r = verifyBased({ repo: REPO, pr: PR, sha: SHA, env: privEnvWith(mixed, "rpl511-mixed"), root: ROOT, base: "dev" });
    assert.equal(r.ok, false, r.message);
  });
  // (11) STRICT 보존: 기록 시 정규화는 정식 ID 로 저장하고 요청 원문을 남긴다(관측 강도 필드는 채우지 않는다).
  check511("RPL-511: 기록 시 별칭은 정식 ID 로 정규화되고 원문은 reviewer_model_requested 에 남는다", () => {
    const f = RR.recordModelFields("claude", "opus", r511Policy);
    assert.equal(f.reviewer_model, "fx-opus-5");
    assert.equal(f.resolution, "ALIAS");
    assert.equal(RR.receiptShapeProblem({ ...unk({ reviewer_model: f.reviewer_model }), reviewer_model_requested: "opus" }), null);
  });
}
// ---- 17. RPL-366 M01 후속 (외부 검수 MAJOR-01): 신뢰 ref 는 완전한 이름(refs/remotes/origin/dev)으로 고정한다 ----
// git 의 축약 ref 규칙은 refs/tags/origin/dev 를 refs/remotes/origin/dev 보다 먼저 고른다. 동명 태그의 정책·병합 기준이 읽히면 안 된다.
{
  const repo = mkdtempSync(join(stateHome, "fullref-"));
  const g = (args, opts = {}) => execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], ...opts }).trim();
  g(["init", "-q", "-b", "master"]);
  const policyAbs = join(repo, "config", "review-policy.json");
  mkdirSync(join(repo, "config"), { recursive: true });
  // 1) 신뢰 정책(refs/remotes/origin/dev): 통합 브랜치 dev
  writeFileSync(policyAbs, JSON.stringify({ integration_branches: { default: ["dev"] } }, null, 2));
  g(["add", "-A"]);
  g(["commit", "-q", "-m", "trusted policy"]);
  const trustedSha = g(["rev-parse", "HEAD"]);
  g(["update-ref", "refs/remotes/origin/dev", trustedSha]);
  // 2) 동명 태그 origin/dev: 다른 정책(tagged)을 담은 커밋
  writeFileSync(policyAbs, JSON.stringify({ integration_branches: { default: ["tagged"] } }, null, 2));
  g(["add", "-A"]);
  g(["commit", "-q", "-m", "tag policy"]);
  g(["tag", "origin/dev", "HEAD"]);
  // 3) 작업 트리는 PR head 수정본(uncommitted)을 가정한다
  g(["reset", "-q", "--hard", trustedSha]);
  writeFileSync(policyAbs, JSON.stringify({ integration_branches: { default: ["pr-edit"] } }, null, 2));
  const trusted = RR.loadBranchPolicy(policyAbs, { trust: "base-ref" });
  assert.equal(trusted.trust, "origin/dev", "사용자에게 보이는 신뢰 기준 이름은 그대로 origin/dev 다");
  assert.deepEqual(trusted.integration.default, ["dev"], "신뢰 정책은 동명 태그(tagged)도 작업 트리(pr-edit)도 아닌 refs/remotes/origin/dev 의 dev 여야 한다");
  assert.deepEqual(trusted.warnings, []);
  // 4) merge-base 도 같은 축약 규칙을 쓰면 안 된다. 태그 origin/dev 를 무관한 커밋(orphan)으로 바꾸면 축약 ref 는 판정을 깨뜨린다.
  g(["checkout", "-q", "--", "config/review-policy.json"]);
  writeFileSync(join(repo, "a.txt"), "x\n");
  g(["add", "-A"]);
  g(["commit", "-q", "-m", "feature"]);
  const head = g(["rev-parse", "HEAD"]);
  const emptyTree = g(["mktree"], { input: "" });
  const orphan = g(["commit-tree", emptyTree, "-m", "orphan"]);
  g(["tag", "-f", "origin/dev", orphan]);
  // RPL-366 MAJOR-02: API base SHA(여기서는 신뢰 ref 의 커밋)를 함께 넘긴다. 로컬 ref 와 같아야 판정한다.
  assert.deepEqual(RR.externalChangedPaths(repo, "dev", head, trustedSha), ["a.txt"], "merge-base 는 refs/remotes/origin/dev 기준이어야 한다(동명 태그 무시)");
  n++; console.log("ok - RPL-366 M01 후속: 신뢰 정책·merge-base 는 refs/remotes/origin/dev 를 읽고 동명 태그 origin/dev 를 무시한다");
}

// ---- 18. RPL-366 M01 후속 2 (외부 검수 MAJOR, R1): 정확한 원격 추적 ref 가 없으면 fail-closed 로 거부한다 ----
// 완전한 이름 refs/remotes/origin/dev 가 없어도 Git 은 같은 이름의 태그(refs/tags/refs/remotes/origin/dev)를 해석한다.
// 그 태그의 정책·변경 파일 기준을 쓰면 안 된다. 정확한 ref 의 SHA 를 show-ref 로 확인하고, 없으면 기본값·거부로 간다.
{
  const repo = mkdtempSync(join(stateHome, "exactref-"));
  const g = (args, opts = {}) => execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], ...opts }).trim();
  g(["init", "-q", "-b", "master"]);
  const policyAbs = join(repo, "config", "review-policy.json");
  mkdirSync(join(repo, "config"), { recursive: true });
  writeFileSync(policyAbs, JSON.stringify({ integration_branches: { default: ["dev"] } }, null, 2));
  g(["add", "-A"]);
  g(["commit", "-q", "-m", "trusted policy"]);
  const trustedSha = g(["rev-parse", "HEAD"]);
  // refs/remotes/origin/dev 는 만들지 않는다(원격 추적 ref 부재). 같은 이름의 태그가 가리키는 커밋은 decoy 정책을 담는다.
  writeFileSync(policyAbs, JSON.stringify({ integration_branches: { default: ["decoy"] } }, null, 2));
  g(["add", "-A"]);
  g(["commit", "-q", "-m", "decoy policy"]);
  const decoySha = g(["rev-parse", "HEAD"]);
  g(["tag", "refs/remotes/origin/dev", "HEAD"]);
  g(["reset", "-q", "--hard", trustedSha]);
  writeFileSync(join(repo, "a.txt"), "x\n");
  g(["add", "-A"]);
  g(["commit", "-q", "-m", "feature"]);
  const head = g(["rev-parse", "HEAD"]);
  // 작업 트리 정책은 PR 수정본을 가정하지 않고 신뢰 정책과 같은 내용을 둔다(fail-closed 기본값과 구별되도록 decoy 는 어디에도 없어야 한다).
  const trusted = RR.loadBranchPolicy(policyAbs, { trust: "base-ref" });
  assert.notDeepEqual(trusted.integration.default, ["decoy"], "동명 태그의 정책(decoy)을 읽으면 안 된다");
  assert.equal(trusted.sources.integration, "failsafe", "정확한 ref 가 없으면 fail-closed 기준으로 내려간다");
  assert.equal(trusted.warnings.length, 1, "신뢰 기준을 못 읽었다는 경고가 있어야 한다");
  // RPL-366 D-m01: 형식이 맞는 API base SHA 를 넘겨서, 거부 이유가 '인자 누락'이 아니라 '정확한 ref 없음'인지 확인한다.
  assert.equal(RR.externalChangedPaths(repo, "dev", head, decoySha), null, "정확한 원격 추적 ref 가 없으면 변경 파일 판정은 거부(null)여야 한다");
  n++; console.log("ok - RPL-366 M01 후속 2: 정확한 원격 추적 ref 가 없으면 동명 태그를 쓰지 않고 fail-closed 로 거부한다");
}

// RPL-526: 순수 동기화 판정(main → 통합 브랜치, merge commit)과 저장소별 경로 허용 목록 fixture.
// 모든 PR 사실은 주입한다(prFacts·delta·policyPath). 실제 GitHub 에는 접근하지 않는다.
{
  const PI_REPO = "ranikun-labs/platform-infra";
  const PI_PR = 12;
  const MAIN_TIP = "d".repeat(40);
  const DEV_TIP = "e".repeat(40);
  const repoPolicy = join(stateHome, "rpl526-review-policy.json");
  writeFileSync(repoPolicy, readFileSync(resolve(here, "../config/review-policy.json"), "utf8"));
  const delta = RR.loadReviewPolicy(DEFAULT_POLICY_PATH).delta;
  const syncFacts = (o = {}) => ({
    state: "open", baseRepo: PI_REPO, headRepo: PI_REPO, baseRef: "develop", baseSha: DEV_TIP,
    headRef: "main", headSha: MAIN_TIP, mergeable: true, mergeableState: "clean", mainTipSha: MAIN_TIP,
    compareStatus: "diverged", files: ["docs/guide.md"], ...o,
  });
  const verdict = (o) => RR.pureSyncVerdict({ repo: PI_REPO, sha: MAIN_TIP, base: "develop", facts: syncFacts(o), delta });

  // (1) 순수 동기화 조건을 모두 만족하면 통과한다.
  assert.equal(verdict().ok, true, "main 현재 끝·충돌 없음·가져올 커밋 있음·경계 밖이면 순수 동기화다");
  n++; console.log("ok - RPL-526 (1): 순수 동기화 조건을 모두 만족하면 통과한다");

  // (2) 조건 하나씩 깨지면 거부한다(포크, 다른 head, main 이 아닌 끝, 충돌, 커밋 없음, 경계 파일, 파일 목록 상한, 승격 base).
  const cases = [
    ["포크 기원", { baseRepo: "other/platform-infra" }],
    ["head 가 main 이 아님", { headRef: "develop" }],
    ["PR head 가 main 의 현재 끝이 아님", { mainTipSha: "f".repeat(40) }],
    ["충돌 계산 전", { mergeable: null }],
    ["충돌(dirty)", { mergeable: false, mergeableState: "dirty" }],
    ["가져올 main 커밋 없음(identical)", { compareStatus: "identical" }],
    ["base 가 main 보다 앞섬(behind)", { compareStatus: "behind" }],
    ["안전 경계 파일 포함", { files: ["docs/a.md", "scripts/lib/review-receipt.mjs"] }],
    ["파일 목록 상한 도달", { files: Array.from({ length: 3000 }, (_, i) => `docs/f${i}.md`) }],
    ["PR 닫힘", { state: "closed" }],
  ];
  for (const [label, o] of cases) {
    assert.equal(verdict(o).ok, false, `순수 동기화 거부: ${label}`);
  }
  assert.equal(RR.pureSyncVerdict({ repo: PI_REPO, sha: MAIN_TIP, base: "main", facts: syncFacts({ baseRef: "main" }), delta }).ok, false, "승격 대상(main)을 base 로 한 동기화는 아니다");
  assert.equal(RR.pureSyncVerdict({ repo: PI_REPO, sha: MAIN_TIP, base: "develop", facts: null, delta }).ok, false, "PR 사실을 못 읽으면 거부");
  n++; console.log("ok - RPL-526 (2): 포크·head·main 끝·충돌·커밋 없음·경계 파일·목록 상한·닫힌 PR 은 순수 동기화가 아니다");

  // (3) 통합 브랜치 목록: platform-infra develop 허용, 미등록 저장소·브랜치 거부, UNKNOWN 완화는 dev 한정.
  const piPolicy = RR.loadBranchPolicy(repoPolicy, { trust: "file" });
  assert.equal(RR.isIntegrationBase(PI_REPO, "develop", piPolicy), true, "platform-infra develop 은 통합 브랜치다");
  assert.equal(RR.isIntegrationBase(PI_REPO, "main", piPolicy), false, "platform-infra main 은 승격 대상이라 통합 브랜치가 아니다");
  assert.equal(RR.isIntegrationBase("acme/app", "develop", piPolicy), false, "미등록 저장소의 develop 은 거부");
  assert.equal(RR.isIntegrationBase(PI_REPO, "release/1", piPolicy), false, "미등록 브랜치는 거부");
  assert.equal(RR.unknownEffortAllowedFor(PI_REPO, "develop", "low", piPolicy), false, "UNKNOWN 완화는 platform-infra develop 에 열리지 않는다");
  assert.equal(RR.unknownEffortAllowedFor("ranikun-labs/oh-my-ai", "dev", "low", piPolicy), true, "dev 의 low UNKNOWN 완화는 기존대로 유지");
  assert.deepEqual([...piPolicy.pathGuard.repos[PI_REPO].allowGlobs], ["docs/**", "README.md"]);
  n++; console.log("ok - RPL-526 (3): 통합 브랜치 목록은 저장소별 명시 값만 따르고 UNKNOWN 완화는 dev 에만 유지된다");

  // (4) 가드: merge commit 은 순수 동기화일 때만 검수 단계로 간다. 그 밖은 거부 문구가 같다.
  const syncCmd = (sha = MAIN_TIP) => `gh api -X PUT repos/${PI_REPO}/pulls/${PI_PR}/merge -f merge_method=merge -f sha=${sha}`;
  const rebaseCmd = (sha = MAIN_TIP) => `gh api -X PUT repos/${PI_REPO}/pulls/${PI_PR}/merge -f merge_method=rebase -f sha=${sha}`;
  const guard = (command, o = {}) => evaluateMergeReceiptGuard({ tool_name: "Bash", tool_input: { command }, cwd: "/tmp" }, env, {
    policyPath: repoPolicy, policyTrust: "file", delta, resolveBase: () => o.base ?? "develop", resolveBaseSha: () => o.baseSha ?? DEV_TIP,
    prFacts: () => (o.facts === undefined ? syncFacts(o.factsPatch) : o.facts),
  });
  const reasonOf = (out) => out?.hookSpecificOutput?.permissionDecisionReason ?? "";
  const isDeny = (out) => out?.hookSpecificOutput?.permissionDecision === "deny";
  const SYNC_FAIL = /순수 동기화로 확인되지 않아/;
  const RECEIPT_MISSING = /검수 기록이 없습니다/;

  // 순수 동기화 PR 은 merge commit 으로 판정 단계를 통과해 검수 기록 단계까지 간다(검수 우회는 없다: 기록이 없으면 여전히 거부).
  const passSync = guard(syncCmd());
  assert.equal(isDeny(passSync), true, "검수 기록이 없으면 순수 동기화도 거부");
  assert.match(reasonOf(passSync), RECEIPT_MISSING, "순수 동기화는 판정 단계를 통과해 검수 기록 확인까지 가야 한다");
  assert.doesNotMatch(reasonOf(passSync), SYNC_FAIL);
  // 조건 위반(새 커밋 = head 가 main 끝이 아님)이면 merge commit 을 거부한다.
  assert.match(reasonOf(guard(syncCmd(), { factsPatch: { mainTipSha: "f".repeat(40) } })), SYNC_FAIL, "main 끝이 아니면 merge commit 거부");
  // 혼합 변경(경계 파일 포함)이면 거부한다.
  assert.match(reasonOf(guard(syncCmd(), { factsPatch: { files: ["scripts/lib/review-receipt.mjs"] } })), SYNC_FAIL, "경계 파일이 섞이면 merge commit 거부");
  // PR 사실을 못 읽으면 거부한다.
  assert.match(reasonOf(guard(syncCmd(), { facts: null })), /다시 확인하지 못했거나/, "PR 사실을 못 읽으면 거부");
  // base 가 판정 뒤 바뀌었으면 거부한다(HEAD/Base 변경 뒤 병합 방지).
  assert.match(reasonOf(guard(syncCmd(), { baseSha: "9".repeat(40) })), /base·HEAD 가 바뀌었습니다/, "base SHA 가 바뀌면 거부");
  // 승격(base main)은 동기화 예외가 있어도 거부한다.
  assert.match(reasonOf(guard(syncCmd(), { base: "main" })), /Owner 확인 대상/, "main 승격은 Owner 확인 대상");
  // 일반 rebase 경로는 그대로 검수 단계로 간다(판정 회귀 없음).
  assert.match(reasonOf(guard(rebaseCmd(), { factsPatch: { compareStatus: "identical" } })), RECEIPT_MISSING, "rebase 일반 PR 은 동기화 판정과 무관하게 검수 기록 단계로 간다");
  // rebase 도 아니고 merge 도 아닌 방식(생략)은 거부한다.
  assert.equal(isDeny(guard(`gh api -X PUT repos/${PI_REPO}/pulls/${PI_PR}/merge -f sha=${MAIN_TIP}`)), true, "merge_method 생략은 거부");
  // 미등록 저장소 develop 은 거부한다.
  assert.match(reasonOf(guard(`gh api -X PUT repos/acme/app/pulls/3/merge -f merge_method=rebase -f sha=${MAIN_TIP}`, { facts: null })), /Owner 확인 대상/, "미등록 저장소는 거부");
  // 경로 허용 목록 밖 파일이 있는 일반 PR 은 Owner 확인 대상으로 거부한다.
  assert.match(reasonOf(guard(rebaseCmd(), { factsPatch: { files: ["environments/prod/iam.tf"] } })), /허용 경로 밖 파일/, "허용 경로 밖 파일은 Owner 확인 대상");
  n++; console.log("ok - RPL-526 (4): 가드는 순수 동기화만 merge commit 으로 판정 단계에 보내고, 승격·경로 밖·HEAD/Base 변경·미등록 저장소는 거부한다");

  // (5) 기존 oh-my-ai 계약은 그대로다: merge commit 은 여전히 거부(동기화 판정 대상 아님), 경로 목록 없음.
  assert.equal(isDeny(evaluateMergeReceiptGuard({ tool_name: "Bash", tool_input: { command: `gh api -X PUT repos/${REPO}/pulls/${PR}/merge -f merge_method=merge -f sha=${SHA}` }, cwd: "/tmp" }, env, { resolveBase: () => "master", prFacts: () => null })), true, "oh-my-ai merge commit 은 거부");
  n++; console.log("ok - RPL-526 (5): oh-my-ai 의 기존 병합 계약(merge commit 거부)은 바뀌지 않는다");
}

// RPL-526 후속(R2): MAJOR 4건(M-01~M-04)과 양성 검증(m-02). 02a645e 에서는 이 함수들이 없거나 다르게 동작해 FAIL 해야 한다.
{
  const PI_REPO = "ranikun-labs/platform-infra";
  const PI_PR = 12;
  const MAIN_TIP = "d".repeat(40);
  const DEV_TIP = "e".repeat(40);
  const DOCS_SHA = "7".repeat(40);
  const repoPolicy = join(stateHome, "rpl526r2-review-policy.json");
  writeFileSync(repoPolicy, readFileSync(resolve(here, "../config/review-policy.json"), "utf8"));
  const noGuardPolicy = join(stateHome, "rpl526r2-no-guard-policy.json");
  writeFileSync(noGuardPolicy, JSON.stringify({ version: 2, integration_branches: { default: ["dev"], repos: { [PI_REPO]: ["develop"] } } }));
  const delta = RR.loadReviewPolicy(DEFAULT_POLICY_PATH).delta;
  const piPolicy = RR.loadBranchPolicy(repoPolicy, { trust: "file" });
  // 같은 PR 상세 응답(한 번 조회)에서 만든 사실. 파일 목록 텍스트는 "이름\t이전이름" 줄 형식이다.
  const mkFacts = ({ headRef = "main", headSha = MAIN_TIP, files = ["docs/guide.md"], mergeable = true, mergeableState = "clean", compareStatus = "diverged", baseRef = "develop", state = "open", baseRepo = PI_REPO, headRepo = PI_REPO, mainTip = MAIN_TIP, afterHeadSha = null } = {}) => {
    const d = { state, changed_files: files.length, mergeable, mergeable_state: mergeableState, base: { ref: baseRef, sha: DEV_TIP, repo: { full_name: baseRepo } }, head: { ref: headRef, sha: headSha, repo: { full_name: headRepo } } };
    const after = afterHeadSha ? { ...d, head: { ...d.head, sha: afterHeadSha } } : d;
    return RR.buildPrMergeFacts({ repo: PI_REPO, pr: PI_PR, detailBefore: d, detailAfter: after, mainTipSha: mainTip, compareStatus, filesText: files.map((f) => `${f}\t`).join("\n") });
  };
  const syncOk = (facts) => RR.pureSyncVerdict({ repo: PI_REPO, sha: MAIN_TIP, base: "develop", facts, delta });

  // (M-02) 파일 목록: 이름 수 대조, rename 이전 경로 포함, 빈 목록 거부.
  assert.deepEqual(RR.parsePrFileRecords("docs/a.md\t\nscripts/new.mjs\tscripts/old.mjs\n", 2), ["docs/a.md", "scripts/new.mjs", "scripts/old.mjs"], "rename 은 이전 경로까지 검사 목록에 든다");
  assert.equal(RR.parsePrFileRecords("docs/a.md\t\n", 2), null, "받은 개수가 PR changed_files 와 다르면 목록 무결성 실패(null)");
  assert.equal(RR.parsePrFileRecords("", 0), null, "빈 목록은 확인 불가로 거부(null)");
  assert.equal(RR.parsePrFileRecords("\t\n", 1), null, "빈 파일 이름은 거부");
  // pureSyncVerdict 는 빈 파일 목록을 통과시키면 안 된다.
  const emptyFiles = mkFacts({ files: ["docs/guide.md"] });
  emptyFiles.files = [];
  assert.equal(syncOk(emptyFiles).ok, false, "빈 변경 파일 목록은 순수 동기화가 아니다");
  n++; console.log("ok - RPL-526 R2 (M-02): 파일 목록은 개수 대조·rename 이전 경로·빈 목록을 모두 검사한다");

  // (M-03) 기존 Owner 확인 경로(PROTECTED_PATHS·경계·신뢰 루트)는 동기화 예외에서도 거부한다.
  for (const f of ["scripts/test-git-rules-contract.mjs", "scripts/fixtures/git-rules-section.snapshot.md", "hooks/session-start.mjs", "config/review-policy.json"]) {
    assert.equal(syncOk(mkFacts({ files: ["docs/a.md", f] })).ok, false, `동기화 예외에서 Owner 확인 경로 거부: ${f}`);
  }
  assert.equal(syncOk(mkFacts({ files: ["docs/a.md"] })).ok, true, "docs 만 바뀐 동기화는 통과");
  n++; console.log("ok - RPL-526 R2 (M-03): 순수 동기화도 기존 Owner 확인 경로(보호 규칙 파일·신뢰 루트)를 거부한다");

  // (M-04) 같은 PR 상세 응답 하나에서 Base 이름·Base SHA·HEAD를 고정한다. 마지막 재조회에서 HEAD 가 바뀌면 사실을 버린다.
  assert.equal(mkFacts({ afterHeadSha: "6".repeat(40) }), null, "병합 직전 재조회에서 HEAD 가 바뀌면 사실을 만들지 않는다(null)");
  assert.equal(mkFacts().headSha, MAIN_TIP, "사실의 HEAD 는 PR 상세 응답 값이다");
  assert.equal(mkFacts().baseSha, DEV_TIP, "사실의 Base SHA 는 같은 PR 상세 응답 값이다");
  n++; console.log("ok - RPL-526 R2 (M-04): PR 사실은 한 번의 상세 응답에 고정되고 병합 직전 재조회가 다르면 버린다");

  // (M-01) 경로 허용 목록은 저장소 정책이 있어야 하고, 목록 밖 파일은 Owner 확인 대상이다. 공통 판정 한 곳(verify)이 훅·pr-finish·CLI 에 같이 쓰인다.
  assert.equal(typeof RR.pathGuardProblem, "function", "경로 판정 함수가 공통 모듈에 있어야 한다");
  assert.notEqual(RR.pathGuardProblem(PI_REPO, ["environments/prod/iam.tf"], piPolicy), null, "IAM 경로는 Owner 확인 대상");
  assert.equal(RR.pathGuardProblem(PI_REPO, ["docs/a.md"], piPolicy), null, "docs 는 허용");
  assert.equal(RR.isIntegrationBase(PI_REPO, "develop", RR.loadBranchPolicy(noGuardPolicy, { trust: "file" })), false, "경로 정책이 없는 develop 등록은 fail-closed 로 통합 브랜치가 아니다");
  const iamFacts = mkFacts({ files: ["environments/prod/iam.tf"], headRef: "feat-iam", headSha: DOCS_SHA });
  const iamVerify = RR.verifyReviewReceipt({ repo: PI_REPO, pr: PI_PR, sha: DOCS_SHA, env, root: ROOT, base: "develop", baseSha: DEV_TIP, policyPath: repoPolicy, policyTrust: "file", branchPolicy: piPolicy, prFacts: () => iamFacts });
  assert.equal(iamVerify.ok, false, "IAM 경로 PR 은 검수 기록이 있어도 거부");
  assert.match(iamVerify.message, /허용 경로 밖 파일/, "거부 사유는 허용 경로 밖 파일");
  const noFactsVerify = RR.verifyReviewReceipt({ repo: PI_REPO, pr: PI_PR, sha: DOCS_SHA, env, root: ROOT, base: "develop", baseSha: DEV_TIP, policyPath: repoPolicy, policyTrust: "file", branchPolicy: piPolicy });
  assert.equal(noFactsVerify.ok, false, "경로 정책 저장소에서 PR 사실을 못 얻으면 fail-closed(pr-finish 와 CLI 의 기본 호출 포함)");
  n++; console.log("ok - RPL-526 R2 (M-01): 공통 검수 판정이 경로 허용 목록을 강제하고, 사실을 못 얻으면 거부한다");

  // (m-02) 양성 경로: 유효한 검수 기록 + docs 만 바뀐 develop PR 은 실제 허용 판정까지 간다.
  clearReceipts();
  writeBoundReceipt(good({ repo: PI_REPO, pr: PI_PR, head_sha: DOCS_SHA, grade: "low", reviewer_model: "claude-opus-4", reviewer_effort: "medium" }), { root: ROOT });
  const docsFacts = mkFacts({ files: ["docs/a.md"], headRef: "feat-docs", headSha: DOCS_SHA });
  const docsVerify = RR.verifyReviewReceipt({ repo: PI_REPO, pr: PI_PR, sha: DOCS_SHA, env, root: ROOT, base: "develop", baseSha: DEV_TIP, policyPath: repoPolicy, policyTrust: "file", branchPolicy: piPolicy, prFacts: () => docsFacts });
  assert.equal(docsVerify.ok, true, `docs 만 바뀐 develop PR 은 유효 검수 기록으로 허용된다(거부 사유: ${docsVerify.message ?? ""})`);
  n++; console.log("ok - RPL-526 R2 (m-02): 유효한 검수 기록과 허용 경로만 있으면 develop 대상 병합이 허용 판정에 도달한다");
  clearReceipts();
}

// RPL-526 R3(#482 M-04·m-02): 항목별 개별 관측. check 로 감싸 한 번 실행에서 각 항목이 ok/FAIL 을 따로 남기고, 끝에서 실패를 던진다.
{
  const PI_REPO = "ranikun-labs/platform-infra";
  const PI_PR = 12;
  const MAIN_TIP = "d".repeat(40);
  const DEV_TIP = "e".repeat(40);
  const DOCS_SHA = "7".repeat(40);
  const repoPolicy = join(stateHome, "rpl526r3-review-policy.json");
  writeFileSync(repoPolicy, readFileSync(resolve(here, "../config/review-policy.json"), "utf8"));
  const delta = RR.loadReviewPolicy(DEFAULT_POLICY_PATH).delta;
  const piPolicy = RR.loadBranchPolicy(repoPolicy, { trust: "file" });
  const failures = [];
  const check = (name, fn) => {
    try {
      fn();
      console.log(`ok - ${name}`);
    } catch (e) {
      failures.push(name);
      console.log(`FAIL - ${name}: ${String(e.message).split("\n")[0]}`);
    }
  };
  const docsDetail = (o = {}) => ({
    state: "open", changed_files: 1, mergeable: true, mergeable_state: "clean",
    base: { ref: "develop", sha: DEV_TIP, repo: { full_name: PI_REPO } },
    head: { ref: "feat-docs", sha: DOCS_SHA, repo: { full_name: PI_REPO } }, ...o,
  });
  const docsFacts = (o = {}) => RR.buildPrMergeFacts({ detailBefore: docsDetail(o), detailAfter: docsDetail(o), mainTipSha: MAIN_TIP, compareStatus: "ahead", filesText: "docs/a.md\t\n" });
  const verifyWith = (baseSha, facts) => RR.verifyReviewReceipt({ repo: PI_REPO, pr: PI_PR, sha: DOCS_SHA, env, root: ROOT, base: "develop", baseSha, policyPath: repoPolicy, policyTrust: "file", branchPolicy: piPolicy, prFacts: () => facts });

  check("M-04: 공통 판정은 호출자 Base SHA 와 PR 사실의 Base SHA 가 다르면 거부한다(반례: A vs B)", () => {
    const r = verifyWith("1".repeat(40), docsFacts());
    assert.equal(r.ok, false, "Base SHA 불일치는 거부");
    assert.match(r.message, /Base SHA/, "거부 사유는 Base SHA 불일치");
  });
  check("M-04: 같은 Base SHA 면 Base 대조는 통과하고 다음 단계(검수 기록)로 간다", () => {
    const r = verifyWith(DEV_TIP, docsFacts());
    assert.equal(r.ok, false, "검수 기록이 없으므로 거부");
    assert.match(r.message, /검수 기록이 없습니다/, "Base 가 같으면 검수 기록 단계까지 간다");
  });
  check("M-04: 파일 조회 전후 mergeable 이 바뀌면 PR 사실을 버린다(반례)", () => {
    const r = RR.buildPrMergeFacts({ detailBefore: docsDetail(), detailAfter: docsDetail({ mergeable: false, mergeable_state: "dirty" }), mainTipSha: MAIN_TIP, compareStatus: "ahead", filesText: "docs/a.md\t\n" });
    assert.equal(r, null, "조회 전후 mergeable 변경은 사실로 쓰지 않는다");
  });
  check("M-04: 파일 조회 전후 changed_files 가 바뀌면 PR 사실을 버린다(반례)", () => {
    const r = RR.buildPrMergeFacts({ detailBefore: docsDetail(), detailAfter: docsDetail({ changed_files: 2 }), mainTipSha: MAIN_TIP, compareStatus: "ahead", filesText: "docs/a.md\t\n" });
    assert.equal(r, null, "조회 전후 changed_files 변경은 사실로 쓰지 않는다");
  });
  check("m-02: 순수 동기화 판정 + 유효 검수 기록 + merge 방식이 가드에서 허용된다", () => {
    writeBoundReceipt(good({ repo: PI_REPO, pr: PI_PR, head_sha: MAIN_TIP, grade: "low", reviewer_model: "claude-opus-4", reviewer_effort: "medium" }), { root: ROOT });
    const syncDet = { state: "open", changed_files: 1, mergeable: true, mergeable_state: "clean", base: { ref: "develop", sha: DEV_TIP, repo: { full_name: PI_REPO } }, head: { ref: "main", sha: MAIN_TIP, repo: { full_name: PI_REPO } } };
    const facts = RR.buildPrMergeFacts({ detailBefore: syncDet, detailAfter: syncDet, mainTipSha: MAIN_TIP, compareStatus: "diverged", filesText: "docs/guide.md\t\n" });
    const out = evaluateMergeReceiptGuard({ tool_name: "Bash", tool_input: { command: `gh api -X PUT repos/${PI_REPO}/pulls/${PI_PR}/merge -f merge_method=merge -f sha=${MAIN_TIP}` }, cwd: "/tmp" }, env, { policyPath: repoPolicy, policyTrust: "file", delta, resolveBase: () => "develop", resolveBaseSha: () => DEV_TIP, prFacts: () => facts });
    assert.equal(out, null, `순수 동기화 양성 경로는 거부하지 않는다(거부 사유: ${out?.hookSpecificOutput?.permissionDecisionReason ?? ""})`);
    clearReceipts();
  });

  // RPL-526 B: Owner 승인 기반 병합 계약. 정상 경로와 실패 경로(승인 없음, 다른 HEAD 승인, 철회, 본인 승인, 리뷰 조회 실패, 보호 파일 없음, base 불일치)를 확인한다.
  const OWNER_BASE_SHA = "e".repeat(40);
  const ownerBp = { ...RR.loadBranchPolicy(DEFAULT_POLICY_PATH, { trust: "file" }), ownerApproval: { repos: { [REPO]: { logins: ["owner-a"] } } } };
  const ownerFacts = (o = {}) => ({ state: "open", baseRepo: REPO, headRepo: REPO, baseRef: "dev", baseSha: OWNER_BASE_SHA, headRef: "feat/x", headSha: SHA, mergeable: true, mergeableState: "clean", mainTipSha: null, compareStatus: "ahead", prAuthor: "ai-user", files: ["scripts/lib/review-receipt-merge-guard.mjs", "docs/a.md"], ...o });
  const ownerVerify = (facts, reviews) => verifyReviewReceipt({ repo: REPO, pr: PR, sha: SHA, env, root: ROOT, cwd: here, policyPath: DEFAULT_POLICY_PATH, policyTrust: "file", base: "dev", baseSha: OWNER_BASE_SHA, branchPolicy: ownerBp, prFacts: () => facts, ownerReviews: () => reviews });
  const APPROVED = (login, sha) => ({ user: { login }, state: "APPROVED", commit_id: sha });
  const CHANGES = (login, sha) => ({ user: { login }, state: "CHANGES_REQUESTED", commit_id: sha });
  const ownerPolicy = RR.loadReviewPolicyTrusted(DEFAULT_POLICY_PATH, { trust: "file" });
  check("RPL-526 B: Owner 확인 경로가 바뀌고 승인이 없으면 거부한다", () => {
    clearReceipts();
    const r = ownerVerify(ownerFacts(), []);
    assert.equal(r.ok, false);
    assert.match(r.message, /Owner APPROVED/);
  });
  check("RPL-526 B: 다른 HEAD 에 대한 Owner 승인은 인정하지 않는다", () => {
    const r = ownerVerify(ownerFacts(), [APPROVED("owner-a", OTHER)]);
    assert.equal(r.ok, false);
    assert.match(r.message, /Owner APPROVED/);
  });
  check("RPL-526 B: 승인 뒤 같은 Owner 가 변경 요청하면 철회로 보고 거부한다", () => {
    const r = ownerVerify(ownerFacts(), [APPROVED("owner-a", SHA), CHANGES("owner-a", SHA)]);
    assert.equal(r.ok, false);
    assert.match(r.message, /Owner APPROVED/);
  });
  check("RPL-526 B: PR 작성자 본인 승인은 인정하지 않는다", () => {
    const r = ownerVerify(ownerFacts({ prAuthor: "owner-a" }), [APPROVED("owner-a", SHA)]);
    assert.equal(r.ok, false);
    assert.match(r.message, /Owner APPROVED/);
  });
  check("RPL-526 B: 리뷰 목록을 읽지 못하면 거부한다(fail-closed)", () => {
    const r = ownerVerify(ownerFacts(), null);
    assert.equal(r.ok, false);
    assert.match(r.message, /읽지 못해/);
  });
  check("RPL-526 B: 같은 HEAD 의 신뢰 Owner APPROVED 가 있으면 Owner 게이트를 통과해 검수 기록 단계로 간다(정상 경로)", () => {
    clearReceipts();
    const r = ownerVerify(ownerFacts(), [APPROVED("owner-a", SHA)]);
    assert.equal(r.ok, false);
    assert.equal(r.stopped_reason, RR.RECEIPT_REASON.missing, r.message);
  });
  check("RPL-526 B: Owner 확인 경로가 없는 PR 은 승인 없이도 검수 기록 단계로 간다", () => {
    clearReceipts();
    const r = ownerVerify(ownerFacts({ files: ["docs/a.md"] }), []);
    assert.equal(r.stopped_reason, RR.RECEIPT_REASON.missing, r.message);
  });
  check("RPL-526 B: Base SHA 가 바뀌었으면 승인과 무관하게 거부한다", () => {
    const r = ownerVerify(ownerFacts({ baseSha: OTHER }), [APPROVED("owner-a", SHA)]);
    assert.equal(r.ok, false);
    assert.match(r.message, /Base SHA/);
  });
  check("RPL-526 B: 판정 함수 단위 - 로그인 목록이 없으면 Owner 승인을 판정하지 않고 거부한다", () => {
    const msg = RR.ownerApprovalDecision({ ownerPaths: ["config/review-policy.json"], reviews: [APPROVED("owner-a", SHA)], headSha: SHA, prAuthor: "ai-user", logins: [] });
    assert.match(msg, /로그인 목록/);
    assert.equal(RR.ownerApprovalDecision({ ownerPaths: ["config/review-policy.json"], reviews: [APPROVED("owner-a", SHA)], headSha: SHA, prAuthor: "ai-user", logins: ["owner-a"] }), null);
  });
  check("RPL-526 B: Owner 확인 경로 분류 - 보호·신뢰 루트·키워드는 Owner, 경계 문서·스킬은 외부 검수 대상", () => {
    const yes = ["scripts/fixtures/git-rules-section.snapshot.md", "scripts/lib/review-receipt-merge-guard.mjs", "config/review-policy.json", ".github/workflows/x.yml", "src/auth/login.ts"];
    const no = ["skills/senior/SKILL.md", "instructions/harness.md", "docs/a.md"];
    for (const f of yes) assert.equal(RR.isOwnerConfirmPath(f, ownerPolicy), true, f);
    for (const f of no) assert.equal(RR.isOwnerConfirmPath(f, ownerPolicy), false, f);
  });
  check("RPL-526 B: 정책 - 기본값은 Owner 승인 병합이 꺼져 있고, 잘못된 로그인은 끈 채 경고한다", () => {
    assert.equal(RR.ownerApprovalEnabled(RR.loadBranchPolicy(DEFAULT_POLICY_PATH, { trust: "file" }), REPO), false);
    const raw = JSON.parse(readFileSync(DEFAULT_POLICY_PATH, "utf8"));
    const badPath = join(stateHome, "bad-owner-policy.json");
    writeFileSync(badPath, JSON.stringify({ ...raw, owner_approval: { repos: { [REPO]: { logins: ["bad login!"] } } } }));
    const bad = RR.loadBranchPolicy(badPath, { trust: "file" });
    assert.equal(RR.ownerApprovalEnabled(bad, REPO), false);
    assert.ok(bad.warnings.some((w) => /owner_approval/.test(w)), "경고가 있어야 한다");
  });
  check("RPL-526 B: 환경 오류 사유 - 저장소 밖 실행과 base 최신화 필요를 정책 거부와 다른 말로 낸다", () => {
    assert.match(RR.externalPathsReason(tmpdir(), "dev", SHA, "d".repeat(40)), /저장소 밖/);
    assert.match(RR.externalPathsReason(here, "dev", SHA, "d".repeat(40)), /base 최신화 필요|로컬 origin\/dev 기준이 없습니다/);
  });

  if (failures.length > 0) throw new Error(`RPL-526 R3 실패 ${failures.length}건: ${failures.join(" | ")}`);
  n++; console.log("ok - RPL-526 R3: 항목별 개별 관측 블록 완료");
}

rmSync(stateHome, { recursive: true, force: true });
assert.equal(existsSync(stateHome), false);
console.log(`test-review-receipt: ok (${n} tests)`);
