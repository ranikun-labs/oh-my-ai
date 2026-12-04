// 훅 1회 실행 비용 측정 러너 (측정 전용: 레포 파일 수정 없음, 상태 파일은 scratch의 XDG_STATE_HOME으로 격리)
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";

const B = "/tmp/claude-0/s/127723048111/scratchpad/hook-bench";
const REPO = "/home/user/oh-my-ai";
const N = 20;
const WARMUP = 2;

const env = { ...process.env, XDG_STATE_HOME: `${B}/xdg` };
delete env.OH_MY_AI_AUTO_UPDATE; // 기본값 유지: 자동 최신화(git fetch)는 꺼진 상태로 측정

const base = { session_id: "bench-s1", cwd: REPO };
const OMA = (rt, ev) => `if [ -x "$HOME/.local/bin/oh-my-ai" ]; then "$HOME/.local/bin/oh-my-ai" hook ${rt} ${ev}; else cat >/dev/null 2>&1 || :; fi`;
const FIND = `if [ -d "./docs/context" ]; then FILES=$(find ./docs/context -name "*.md" 2>/dev/null | sort); if [ -n "$FILES" ]; then echo "[HARNESS:context] Available project context:"; echo "$FILES" | sed 's|^|  |'; else echo "[HARNESS:context] docs/context/ exists but empty — use project-context skill to create"; fi; fi`;
const SKILL = `S=$(jq -r '.tool_input.skill // empty' 2>/dev/null); [ -n "$S" ] && "$HOME/.local/bin/harness-event" emit skill-start --skill "$S" --runtime claude; true`;

const cases = [
  // 기준선
  { group: "기준선", event: "node -e 0", runtime: "-", cmd: "node -e 0", input: "" },
  { group: "기준선", event: "node --version", runtime: "-", cmd: "node --version", input: "" },
  { group: "기준선", event: "빈 ESM 스크립트 실행", runtime: "-", cmd: `node ${B}/noop.mjs`, input: "" },
  { group: "기준선", event: "import만 수행(oh-my-ai 상단 모듈 15개 동적 import)", runtime: "-", cmd: `node ${B}/imports-only.mjs`, input: "" },
  // Claude 훅 (settings.json 명령 문자열 그대로 sh -c 실행)
  { group: "훅", event: "SessionStart #1 (oh-my-ai)", runtime: "claude", cmd: OMA("claude", "SessionStart"), input: { ...base, hook_event_name: "SessionStart", source: "startup" } },
  { group: "훅", event: "SessionStart #2 (docs/context find)", runtime: "claude", cmd: FIND, input: "" },
  { group: "훅", event: "UserPromptSubmit", runtime: "claude", cmd: OMA("claude", "UserPromptSubmit"), input: { ...base, hook_event_name: "UserPromptSubmit", prompt: "훅 지연 측정용 테스트 문장입니다. 수정 작업이 아닙니다." } },
  { group: "훅", event: "PreToolUse (Bash)", runtime: "claude", cmd: OMA("claude", "PreToolUse"), input: { ...base, hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "echo bench" } } },
  { group: "훅", event: "PostToolUse (Bash)", runtime: "claude", cmd: OMA("claude", "PostToolUse"), input: { ...base, hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command: "echo bench" }, tool_response: { stdout: "bench\n", stderr: "", exit_code: 0 } } },
  { group: "훅", event: "PostToolUse (Edit)", runtime: "claude", cmd: OMA("claude", "PostToolUse"), input: { ...base, hook_event_name: "PostToolUse", tool_name: "Edit", tool_input: { file_path: `${B}/dummy.md`, old_string: "a", new_string: "b" } } },
  { group: "훅", event: "PostToolUse (Skill) → harness-event", runtime: "claude", cmd: SKILL, input: { ...base, hook_event_name: "PostToolUse", tool_name: "Skill", tool_input: { skill: "f1" } } },
  { group: "훅", event: "SessionEnd", runtime: "claude", cmd: OMA("claude", "SessionEnd"), input: { ...base, hook_event_name: "SessionEnd", reason: "other" } },
  // Codex 훅 (codex/hooks.json)
  { group: "훅", event: "SessionStart (codex)", runtime: "codex", cmd: OMA("codex", "SessionStart"), input: { ...base, hook_event_name: "SessionStart", source: "startup" } },
  { group: "훅", event: "UserPromptSubmit (codex)", runtime: "codex", cmd: OMA("codex", "UserPromptSubmit"), input: { ...base, hook_event_name: "UserPromptSubmit", prompt: "훅 지연 측정용 테스트 문장입니다." } },
  { group: "훅", event: "PostToolUse (codex, Bash)", runtime: "codex", cmd: OMA("codex", "PostToolUse"), input: { ...base, hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command: "echo bench" }, tool_response: { stdout: "bench\n" } } },
  { group: "훅", event: "SessionEnd (codex)", runtime: "codex", cmd: OMA("codex", "SessionEnd"), input: { ...base, hook_event_name: "SessionEnd", reason: "other" } },
];

function runOnce(c) {
  const stdin = c.input === "" ? "" : JSON.stringify(c.input);
  const t0 = process.hrtime.bigint();
  const r = spawnSync("sh", ["-c", c.cmd], { cwd: REPO, env, input: stdin, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  return { ms, status: r.status, error: r.error ? r.error.message : null, stderr: (r.stderr || "").slice(0, 300), stdoutLen: (r.stdout || "").length };
}

function pct(sorted, p) {
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, idx)];
}
const median = (s) => { const m = Math.floor(s.length / 2); return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };

const results = [];
for (const c of cases) {
  for (let i = 0; i < WARMUP; i++) runOnce(c);
  const samples = [];
  const errors = [];
  const statuses = new Set();
  for (let i = 0; i < N; i++) {
    let r = runOnce(c);
    // 같은 실패는 1회만 재시도
    if (r.status !== 0 || r.error) {
      errors.push(`${r.error || `exit ${r.status}`}: ${r.stderr.trim().split("\n")[0] || ""}`);
      r = runOnce(c);
    }
    statuses.add(String(r.status));
    samples.push(r.ms);
    if (r.status !== 0 || r.error) errors.push(`retry: ${r.error || `exit ${r.status}`} ${r.stderr.trim().split("\n")[0] || ""}`);
  }
  const sorted = [...samples].sort((a, b) => a - b);
  results.push({
    group: c.group, event: c.event, runtime: c.runtime,
    median_ms: +median(sorted).toFixed(1), p95_ms: +pct(sorted, 95).toFixed(1),
    min_ms: +sorted[0].toFixed(1), max_ms: +sorted[sorted.length - 1].toFixed(1),
    exit_codes: [...statuses].join(","), errors: [...new Set(errors)].slice(0, 3),
    samples: samples.map((x) => +x.toFixed(1)),
  });
  console.error(`done: ${c.event} median=${median(sorted).toFixed(1)}ms`);
}

const env_info = {
  node: process.version, cpus: os.cpus().length, cpuModel: os.cpus()[0]?.model, platform: `${os.platform()} ${os.release()}`,
  loadavg: os.loadavg().map((x) => +x.toFixed(2)), mem_total_mb: Math.round(os.totalmem() / 1048576),
  date: new Date().toISOString(),
};
fs.writeFileSync(`${B}/results.json`, JSON.stringify({ env: env_info, N, WARMUP, results }, null, 2));
console.log(JSON.stringify({ env: env_info, results: results.map(({ samples, ...r }) => r) }, null, 2));
