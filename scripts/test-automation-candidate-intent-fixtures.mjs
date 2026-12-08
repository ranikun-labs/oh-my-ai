import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { appendAutomationCandidate } from "./lib/work-start-execution-state.mjs";
import {
  publishUserLocalStateAtomically,
  readUserLocalState,
  resolveUserLocalStateLocation,
} from "./lib/user-local-state.mjs";

// RPL-383: 같은 의도의 반복 요청을 원문 없이 세어 3회 이상이면 자동화 후보로 올린다.
// 표현(조사·구두점·티켓/경로/날짜/URL)만 다른 요청은 같은 키로 묶여야 한다.
const harnessRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "oh-my-ai-intent-count."));
const stateRoot = path.join(root, "state-root");
process.env.OH_MY_AI_STATE_ROOT = stateRoot;
process.env.XDG_STATE_HOME = path.join(root, "xdg");
process.env.HOME = path.join(root, "home");

const SAME_INTENT = [
  "PR 템플릿 수동 작성 매번 귀찮아 RPL-101 https://example.com/a",
  "매번 PR 템플릿을 수동으로 작성, 귀찮음. RPL-202 /tmp/x/y.md",
  "PR 템플릿 수동 작성 맨날 귀찮네 RPL-303 2026-12-08",
];
const OTHER_INTENT = "CI 로그 확인 반복 자동화 해줘 RPL-404";
const RAW_TOKENS = ["템플릿", "귀찮", "RPL-101", "RPL-202", "RPL-303", "RPL-404", "example.com", "/tmp/x/y.md", "로그", "PR 템플릿"];

try {
  const harness = makeGitRepo(path.join(root, "harness"));
  const product = makeGitRepo(path.join(root, "product"));
  const options = { productCwd: product };

  // 1) 표현만 다른 같은 의도 3회 -> 카운트 3
  const results = SAME_INTENT.map(prompt => appendAutomationCandidate(harness, prompt, options));
  for (const result of results) assert.equal(result.persisted, true, "candidate persists");
  assert.equal(results[2].intent?.count, 3, "paraphrased same-intent requests share one count");
  assert.equal(results[0].intent?.count, 1, "first occurrence starts at 1");

  // 2) 다른 의도는 다른 키
  const other = appendAutomationCandidate(harness, OTHER_INTENT, options);
  assert.equal(other.intent?.count, 1, "different intent gets its own key");

  // 3) 저장 파일에 원문 문자열이 없고 해시 키만 남는다
  const location = resolveUserLocalStateLocation(harness, "automation/candidates.json", { protectedRepositoryCwds: [product] });
  const text = readUserLocalState(location);
  for (const raw of [...SAME_INTENT, OTHER_INTENT, ...RAW_TOKENS]) {
    assert.ok(!text.includes(raw), `stored state must not contain raw text: ${raw}`);
  }
  const state = JSON.parse(text);
  assert.equal(state.intents.length, 2, "two distinct intents recorded");
  const sameEntry = state.intents.find(entry => entry.count === 3);
  assert.ok(sameEntry, "count 3 entry persisted");
  assert.match(sameEntry.intent_hash, /^[a-f0-9]{64}$/);
  assert.ok(Date.parse(sameEntry.first_seen) <= Date.parse(sameEntry.last_seen));
  assert.ok(state.candidates.every(entry => /^[a-f0-9]{64}$/.test(entry.prompt_hash)), "digest field kept for compatibility");

  // 4) 구형식(digest-only) 저장본을 읽어도 실패하지 않고 새 키를 센다
  const legacyHarness = makeGitRepo(path.join(root, "legacy-harness"));
  const legacyLocation = resolveUserLocalStateLocation(legacyHarness, "automation/candidates.json", { protectedRepositoryCwds: [product] });
  publishUserLocalStateAtomically(legacyLocation, `${JSON.stringify({
    version: 1,
    candidates: [{ ts: new Date().toISOString(), source: "prompt-routing-hook", signal: "toil", prompt_hash: "a".repeat(64) }],
  }, null, 2)}\n`);
  const migrated = appendAutomationCandidate(legacyHarness, SAME_INTENT[0], options);
  assert.equal(migrated.persisted, true, "digest-only legacy-format state is still readable");
  assert.equal(migrated.intent?.count, 1, "new intent counted from zero after digest-only state");

  // 5) 실제 hook 경로: 3번째 표현에서 자동화 후보 안내가 붙는다
  const hookPath = path.join(harnessRoot, "scripts", "prompt-routing-hook.mjs");
  const outputs = SAME_INTENT.map((prompt, index) => {
    const run = spawnSync(process.execPath, [hookPath, "--format=claude-json"], {
      cwd: product,
      input: JSON.stringify({ prompt, session_id: `hook-fixture-${index}`, cwd: product }),
      encoding: "utf8",
      env: { ...process.env },
    });
    assert.equal(run.status, 0, `hook exits 0: ${run.stderr}`);
    return run.stdout;
  });
  assert.ok(!outputs[1].includes("Automation candidate: the same request"), "no candidate note before threshold");
  assert.ok(outputs[2].includes("Automation candidate: the same request"), "candidate note appears at 3rd repetition");
  assert.ok(!outputs[2].includes("RPL-303") && !outputs[2].includes("템플릿"), "hook output never echoes stored text");

  console.log("test-automation-candidate-intent-fixtures: PASS");
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}

function makeGitRepo(directory) {
  fs.mkdirSync(directory, { recursive: true });
  const init = spawnSync("git", ["init", "-q", directory], { encoding: "utf8" });
  assert.equal(init.status, 0, "git init for fixture repository");
  return fs.realpathSync(directory);
}
