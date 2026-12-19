#!/usr/bin/env node
// strategy Skill 라우팅 eval 실행기 (RPL-560).
// skills/strategy/evals/cases.json 의 각 prompt 를 설치된 claude CLI 헤드리스 모드로 1회 실행하고,
// 스트림 출력에서 첫 Skill 도구 호출의 skill 이름을 뽑아 candidates·expected_action 과 비교한다.
// 기본은 건당 1회 실행이며 실패해도 재시도하지 않는다(비용·중복 방지).
//
// 사용:
//   node scripts/run-strategy-routing-eval.mjs                 # 8건 전체
//   node scripts/run-strategy-routing-eval.mjs --only S01,S02  # 일부만
//   node scripts/run-strategy-routing-eval.mjs --out <file>    # 결과 파일 경로 지정
// 결과: skills/strategy/evals/results/<UTC 날짜>-haiku.json (기본)
// 종료 코드: 실행 자체가 실패한 건이 있으면 1, 모든 건이 실행됐으면 0(일치 여부와 무관).
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const MODEL = "claude-haiku-5-5";
const TIMEOUT_MS = 120_000;
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const evalDir = path.join(root, "skills", "strategy", "evals");

function argValue(name) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

const onlyArg = argValue("--only");
const only = onlyArg ? new Set(onlyArg.split(",").map(s => s.trim()).filter(Boolean)) : null;
const utcDate = new Date().toISOString().slice(0, 10);
const outFile = argValue("--out") || path.join(evalDir, "results", `${utcDate}-haiku.json`);

const cases = JSON.parse(fs.readFileSync(path.join(evalDir, "cases.json"), "utf8"));
const selected = only ? cases.filter(c => only.has(c.id)) : cases;

const cliVersion = spawnSync("claude", ["--version"], { encoding: "utf8" });
const claudeVersion = (cliVersion.stdout || "").trim() || "UNKNOWN";

// stream-json 한 줄씩 파싱해 첫 Skill tool_use 의 skill 이름을 찾는다.
function firstSkillCall(stdoutText) {
  for (const line of stdoutText.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { continue; }
    const content = msg?.message?.content;
    if (msg?.type !== "assistant" || !Array.isArray(content)) continue;
    for (const block of content) {
      if (block?.type === "tool_use" && block?.name === "Skill") {
        return String(block?.input?.skill ?? block?.input?.name ?? "UNKNOWN");
      }
    }
  }
  return null;
}

function runOne(prompt) {
  return new Promise(resolve => {
    const args = [
      "-p", prompt,
      "--model", MODEL,
      "--output-format", "stream-json",
      "--verbose",
      "--max-turns", "2",
      "--allowedTools", "Skill",
      "--disallowedTools", "Bash", "Edit", "Write", "Read", "Glob", "Grep", "WebFetch", "WebSearch", "Task",
    ];
    const child = spawn("claude", args, { cwd: root, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => child.kill("SIGTERM"), TIMEOUT_MS);
    child.stdout.on("data", d => { stdout += d; });
    child.stderr.on("data", d => { stderr += d; });
    child.on("error", err => {
      clearTimeout(timer);
      resolve({ status: "NOT_RUN", reason: `spawn error: ${err.message}`, observed: null });
    });
    child.on("close", code => {
      clearTimeout(timer);
      const observed = firstSkillCall(stdout);
      if (observed !== null) return resolve({ status: "RAN", observed, exitCode: code });
      const resultLine = stdout.split(/\r?\n/).filter(l => l.includes('"type":"result"')).pop() || "";
      const reason = code === null
        ? `timeout ${TIMEOUT_MS / 1000}s`
        : `no Skill call (exit ${code})${stderr.trim() ? `: ${stderr.trim().slice(0, 300)}` : ""}`;
      resolve({ status: "RAN", observed: null, exitCode: code, reason, resultLine: resultLine.slice(0, 300) });
    });
  });
}

const results = [];
for (const c of selected) {
  const startedAt = new Date().toISOString();
  const r = await runOne(c.prompt);
  const expected = c.candidates.length === 0 ? "none" : c.candidates.join("|");
  const observedLabel = r.observed ?? "none";
  // 후보가 없는 건은 "strategy 가 뜨지 않음"만 본다(다른 Skill, 예: project-context 는 strategy 오탐이 아님).
  const match = r.status !== "RAN" ? null
    : c.candidates.length === 0 ? r.observed !== "strategy"
    : c.candidates.includes(r.observed);
  results.push({
    id: c.id,
    prompt: c.prompt,
    expected_candidates: c.candidates,
    expected_action: c.expected_action,
    observed_skill: r.status === "RAN" ? observedLabel : null,
    status: r.status,
    match,
    started_at: startedAt,
    exit_code: r.exitCode ?? null,
    reason: r.reason ?? null,
    expected_label: expected,
  });
  process.stderr.write(`${c.id} observed=${observedLabel} expected=${expected} match=${match} status=${r.status}\n`);
}

const doc = {
  run_utc: new Date().toISOString(),
  model: MODEL,
  cli_version: claudeVersion,
  command: `claude -p "<prompt>" --model ${MODEL} --output-format stream-json --verbose --max-turns 2 --allowedTools Skill`,
  timeout_seconds: TIMEOUT_MS / 1000,
  attempts_per_case: 1,
  results,
};
fs.mkdirSync(path.dirname(outFile), { recursive: true });
fs.writeFileSync(outFile, JSON.stringify(doc, null, 2) + "\n");
console.log(`wrote ${path.relative(root, outFile)} (${results.length} case(s))`);
const notRun = results.filter(r => r.status !== "RAN").length;
process.exit(notRun > 0 ? 1 : 0);
