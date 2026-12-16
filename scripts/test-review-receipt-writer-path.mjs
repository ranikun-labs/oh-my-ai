#!/usr/bin/env node
// RPL-401 1단계: 검수자 본인 기록 경로(review-receipt record) 테스트.
// 기존 검증(verify)이 막는지 확인한다. 막히는 항목은 이미 기존 테스트가 있으므로 여기서는 CLI record→verify 왕복으로 다시 본다.
// 임시 XDG_STATE_HOME만 쓴다. 실제 GitHub·실제 ~/.local·~/.claude 에는 접근하지 않는다.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { receiptRoot, receiptFilePath, fullsDirPath, harnessSnapshot } from "./lib/review-receipt.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const CLI = resolve(here, "review-receipt.mjs");
const REPO = "ranikun-labs/oh-my-ai";
const PR = 9;
const OLD_SHA = "1".repeat(40);
const NEW_SHA = "2".repeat(40);

const stateHome = mkdtempSync(join(tmpdir(), "rpl401-writer-path-"));
const emptyConfig = join(stateHome, "no-policy-config");
const env = { ...process.env, XDG_STATE_HOME: stateHome, XDG_CONFIG_HOME: emptyConfig, HOME: stateHome };
delete env.OH_MY_AI_STATE_ROOT;
delete env.OH_MY_AI_MODEL_POLICY;
// RPL-366 D-m01: verify 는 PR base 와 하네스 dev SHA 를 GitHub API 에서 받는다. 테스트는 실제 GitHub 에 접근하지 않고
// PATH 앞의 모의 gh 가 base 이름·base SHA·하네스 dev SHA(로컬 신뢰 ref 와 같은 값)만 답하게 한다. 거부 조건은 그대로다.
const FAKE_GH = [
  "#!/bin/sh",
  "case \"$*\" in",
  "  *git/ref/heads/dev*) echo \"$FAKE_GH_HARNESS_DEV\" ;;",
  "  *.base.ref*) echo dev ;;",
  "  *.base.sha*) echo \"$FAKE_GH_BASE_SHA\" ;;",
  // RPL-526: 병합 사실(PR 상세·파일·비교·main 끝)도 답한다. head.sha 는 검증 호출마다 FAKE_GH_HEAD_SHA 로 준다.
  "  *git/ref/heads/main*) echo \"dddddddddddddddddddddddddddddddddddddddd\" ;;",
  "  *compare/*) echo ahead ;;",
  "  *pulls/9/files*) printf 'docs/context/x.md\\t\\n' ;;",
  "  *pulls/9) printf '%s' '{\"state\":\"open\",\"base\":{\"ref\":\"dev\",\"sha\":\"'\"$FAKE_GH_BASE_SHA\"'\",\"repo\":{\"full_name\":\"ranikun-labs/oh-my-ai\"}},\"head\":{\"ref\":\"feat\",\"sha\":\"'\"$FAKE_GH_HEAD_SHA\"'\",\"repo\":{\"full_name\":\"ranikun-labs/oh-my-ai\"}},\"mergeable\":true,\"mergeable_state\":\"clean\",\"changed_files\":1,\"user\":{\"login\":\"ai-writer\"}}' ;;",
  "  *) echo \"모의 gh: 처리하지 않는 호출\" >&2; exit 1 ;;",
  "esac",
  "",
].join("\n");
const fakeBin = join(stateHome, "fake-bin");
mkdirSync(fakeBin, { recursive: true });
writeFileSync(join(fakeBin, "gh"), FAKE_GH, { mode: 0o755 });
env.PATH = `${fakeBin}${delimiter}${env.PATH ?? ""}`;
env.FAKE_GH_HARNESS_DEV = harnessSnapshot().sha;
env.FAKE_GH_BASE_SHA = "3".repeat(40);
const ROOT = receiptRoot(env);

const clear = () => rmSync(join(ROOT, REPO.split("/")[0]), { recursive: true, force: true });
const base = (sha) => ["--repo", REPO, "--pr", String(PR), "--sha", sha];

// 검수 기록 1회(record CLI). 기본 픽스처는 기존 테스트와 같은 "통과 가능한" 기록이다.
function record(sha, { reviewerId = "reviewer-a", writerId = "writer-b" } = {}) {
  return spawnSync(process.execPath, [CLI, "record", ...base(sha), "--verdict", "MERGE_READY", "--grade", "gate",
    "--reviewer-model", "opus", "--reviewer-effort", "medium", "--reviewer-effort-effective", "medium", "--round", "1",
    "--blocker", "0", "--major", "0", "--minor", "0", "--reviewer-id", reviewerId, "--writer-id", writerId],
  { encoding: "utf8", env });
}
// 병합 직전 검증(verify CLI). 0 = 통과, 1 = 거부.
// RPL-526: 모의 gh 가 PR HEAD 를 검증 대상 SHA 와 같게 답해야 사실 대조를 통과한다(거부 사유는 그대로 판정된다).
const verify = (sha) => spawnSync(process.execPath, [CLI, "verify", ...base(sha)], { encoding: "utf8", env: { ...env, FAKE_GH_HEAD_SHA: sha } });

let n = 0;
const t = (name, fn) => { fn(); n++; console.log(`ok - ${name}`); };

t("검수자 id와 Writer id가 같으면 기록은 저장되고 병합 검증에서 거부된다(review_receipt_rejected)", () => {
  clear();
  const rec = record(NEW_SHA, { reviewerId: "same-id", writerId: "same-id" });
  // 현재 동작: record 는 감사용으로 저장하고 종료 코드 0을 낸다. 거부 판정은 "병합 검증 거부 예상" 줄과 verify 가 한다.
  assert.equal(rec.status, 0, rec.stderr);
  assert.match(rec.stdout, /병합 검증 거부 예상/);
  const ver = verify(NEW_SHA);
  assert.equal(ver.status, 1, ver.stdout + ver.stderr);
  assert.match(ver.stdout, /review_receipt_rejected/);
});

t("이전 HEAD 기록은 새 HEAD 판정에 재사용되지 않는다(review_receipt_mismatch)", () => {
  clear();
  assert.equal(record(OLD_SHA).status, 0);
  // 새 commit이 생겼는데 새 HEAD 기록이 없다. 이전 기록으로 통과하면 안 된다.
  const ver = verify(NEW_SHA);
  assert.equal(ver.status, 1, ver.stdout + ver.stderr);
  assert.match(ver.stdout, /review_receipt_mismatch/);
});

t("새 HEAD 기록이 최신이면 이전 HEAD는 더 이상 통과하지 않는다(review_receipt_mismatch)", () => {
  clear();
  assert.equal(record(OLD_SHA).status, 0);
  assert.equal(record(NEW_SHA).status, 0);
  assert.equal(verify(NEW_SHA).status, 0);
  const stale = verify(OLD_SHA);
  assert.equal(stale.status, 1, stale.stdout + stale.stderr);
  assert.match(stale.stdout, /review_receipt_mismatch/);
});

t("한계: 영수증 파일을 손으로 써도 판정 로직은 파일 내용만 본다(위조 방지 아님)", () => {
  clear();
  const file = receiptFilePath(ROOT, REPO, PR);
  mkdirSync(join(file, ".."), { recursive: true });
  // 같은 검수자·작성자 id 위조는 기존 검증이 거부한다(위 첫 번째 테스트). 여기서는 다른 id 로 쓴 파일이 통과하는 것을 기록한다.
  const forged = {
    repo: REPO, pr: PR, head_sha: NEW_SHA, verdict: "MERGE_READY", grade: "gate",
    reviewer_provider: "claude", reviewer_model: "opus", reviewer_effort: "medium",
    reviewer_effort_requested: "medium", reviewer_effort_effective: "medium", effort_evidence: "runtime_observed",
    round: 1, findings: { blocker: 0, major: 0, minor: 0 },
    reviewer_id: "forged-reviewer", writer_id: "writer-b", recorded_at: new Date().toISOString(),
  };
  writeFileSync(file, JSON.stringify(forged));
  // 최신 파일만 위조하면 append-only 이력(.fulls)과 맞지 않아 거부된다.
  const onlyLatest = verify(NEW_SHA);
  assert.equal(onlyLatest.status, 1, onlyLatest.stdout + onlyLatest.stderr);
  // 이력 파일까지 같은 내용으로 쓰면 통과한다. 서명이나 서버 대조가 없어서 로컬 쓰기 권한이 있으면 만들 수 있다.
  const histDir = fullsDirPath(ROOT, REPO, PR);
  mkdirSync(histDir, { recursive: true });
  writeFileSync(join(histDir, `00000001-${NEW_SHA}.json`), JSON.stringify(forged));
  assert.equal(verify(NEW_SHA).status, 0);
});

clear();
rmSync(stateHome, { recursive: true, force: true });
console.log(`all ${n} writer-path checks passed`);
