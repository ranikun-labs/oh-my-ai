// RPL-352 불편 신호 안내 회귀 (prompt-routing hook 경로). 격리된 임시 상태 루트만 쓴다.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const hookPath = path.join(root, "scripts", "prompt-routing-hook.mjs");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "oh-my-ai-complaint-signal-"));
const state = path.join(tmp, "state");
const product = path.join(tmp, "product");
fs.mkdirSync(state, { mode: 0o700 });
fs.mkdirSync(product, { mode: 0o700 });
const env = { ...process.env };
for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE"]) delete env[key];

const fence = "`".repeat(3);
const COMPLAINT = "Complaint signal (advisory)";

function run(prompt) {
  const input = JSON.stringify({ prompt, session_id: "complaint-signal-test" });
  const result = spawnSync(process.execPath, [hookPath, "--format=claude-json"], {
    cwd: product,
    env: { ...env, OH_MY_AI_STATE_ROOT: state },
    input, encoding: "utf8", timeout: 10000,
  });
  assert.equal(result.error, undefined, result.error?.message);
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

function context(stdout) {
  if (!stdout.trim()) return "";
  return JSON.parse(stdout).hookSpecificOutput?.additionalContext ?? "";
}

const positive = [
  "이런 불편함 있음 자동으로 제안 못해줘?",
  "왜 이래? 방금 답이 또 이상해",
  "이 표현 좀 헷갈려",
  "답을 못 알아듣는 것 같아 짜증난다",
  "또 이래, 이번에도 같은 실수",
];
for (const prompt of positive) {
  const ctx = context(run(prompt));
  assert.ok(ctx.includes(COMPLAINT), `complaint note expected: ${prompt}`);
  assert.ok(ctx.includes("Propose only; do not create tickets automatically."), `advisory-only wording: ${prompt}`);
}

// 인용·코드·인라인 코드 안의 신호는 불편 안내를 만들지 않는다.
const negative = [
  ["> 이런 불편함이 있다고 인용만 한 거야", "blockquote"],
  [`${fence}text\n불편하고 짜증나\n${fence}\n이 함수 설명해줘`, "fenced code"],
  ["`짜증` 이라는 단어는 무슨 뜻이야?", "inline code"],
  ["What is HTTP?", "neutral"],
];
for (const [prompt, label] of negative) {
  const ctx = context(run(prompt));
  assert.ok(!ctx.includes(COMPLAINT), `no complaint note expected (${label})`);
}

// 기존 toil 신호 동작은 그대로 유지된다.
const toilCtx = context(run("매번 같은 배포 절차를 자동화해줘"));
assert.ok(toilCtx.includes("Toil signal"), "existing toil signal must still be routed");
assert.ok(!toilCtx.includes(COMPLAINT), "toil-only prompt must not trigger complaint note");

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`complaint signal routing PASS: positive ${positive.length}, negative ${negative.length}, toil regression 1.`);
