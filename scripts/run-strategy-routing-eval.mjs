#!/usr/bin/env node
// strategy Skill 라우팅 eval 실행기 (RPL-560).
// 케이스 파일의 각 prompt 를 설치된 claude CLI 헤드리스 모드로 1회 실행하고 호출된 Skill 을 판정한다.
// 기본은 건당 1회 실행이며 실패해도 재시도하지 않는다(비용·중복 방지).
//
// 판정 기준 (criteria_version v2):
//  - 자연어 케이스(prompt 가 "/" 로 시작하지 않음): 첫 Skill tool_use 의 skill 이름만 본다(v1 과 동일).
//  - 명시 슬래시 케이스(prompt 가 "/" 로 시작): 아래 중 하나면 호출로 본다.
//      (a) Skill tool_use 의 skill 이 기대 스킬 또는 그 별칭과 같음
//      (b) 세션 transcript 의 user 메시지에 기대 스킬 또는 별칭의 <command-name> 주입이 보임
//    별칭: ALIASES 참조(예: "전략" → strategy). 별칭은 strategy 로 넘기는 얇은 wrapper 이므로 호출로 센다.
//    stream-json stdout 에는 command 주입이 나타나지 않으므로(확인됨) (b)는 transcript 파일에서 읽는다.
//    transcript 를 찾지 못하고 Skill 호출도 없으면 NOT_VERIFIABLE 로 표기하고 추정하지 않는다.
//
// 사용:
//   node scripts/run-strategy-routing-eval.mjs                          # 기본 cases.json 전체
//   node scripts/run-strategy-routing-eval.mjs --cases skills/strategy/evals/holdout-cases.json
//   node scripts/run-strategy-routing-eval.mjs --only S01,S02           # 일부만
//   node scripts/run-strategy-routing-eval.mjs --out <file>            # 결과 파일 경로 지정
//   node scripts/run-strategy-routing-eval.mjs --use-user-config       # 사용자 CLAUDE_CONFIG_DIR 사용(기본은 임시 설정)
// 기본 임시 설정(CLAUDE_CONFIG_DIR)에는 저장소 루트 신뢰 항목(hasTrustDialogAccepted)만 둔다.
//   사용자 설정·자격증명은 복사하지 않는다. 신뢰가 없으면 .claude/skills 와 settings 가 무시된다(기존 결과 reason 참고).
// 결과: skills/strategy/evals/results/<UTC 날짜>-haiku.json (기본)
// 종료 코드: 실행 자체가 실패(NOT_RUN)한 건이 있으면 1, 아니면 0(일치 여부·NOT_VERIFIABLE 과 무관).
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const CRITERIA_VERSION = "v2";
export const MODEL = "claude-haiku-5-5";
const TIMEOUT_MS = 120_000;
// 별칭 → 대상 스킬. 별칭 Skill 은 본문 없이 strategy 호출만 지시한다(skills/전략/SKILL.md).
export const ALIASES = { strategy: ["전략"] };

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const evalDir = path.join(root, "skills", "strategy", "evals");

export function isExplicitSlash(prompt) {
  return String(prompt).trimStart().startsWith("/");
}

// stream-json 한 줄씩 파싱: 세션 id(system init), Skill tool_use 이름 목록(순서 유지).
export function parseStream(text) {
  const skillCalls = [];
  let sessionId = null;
  for (const line of String(text).split(/\r?\n/)) {
    if (!line.trim()) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { continue; }
    if (msg?.type === "system" && msg?.subtype === "init" && !sessionId && msg.session_id) {
      sessionId = String(msg.session_id);
    }
    const content = msg?.message?.content;
    if (msg?.type !== "assistant" || !Array.isArray(content)) continue;
    for (const block of content) {
      if (block?.type === "tool_use" && block?.name === "Skill") {
        skillCalls.push(String(block?.input?.skill ?? block?.input?.name ?? "UNKNOWN"));
      }
    }
  }
  return { sessionId, skillCalls };
}

// transcript(jsonl) 의 user 메시지에서 <command-name>…</command-name> 값을 모은다.
export function extractCommandNames(transcriptText) {
  const names = [];
  for (const line of String(transcriptText).split(/\r?\n/)) {
    if (!line.trim()) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { continue; }
    if (msg?.type !== "user") continue;
    const c = msg?.message?.content;
    const text = typeof c === "string" ? c
      : Array.isArray(c) ? c.map(b => (b?.type === "text" ? b.text : "")).join("\n") : "";
    for (const m of text.matchAll(/<command-name>([^<]+)<\/command-name>/g)) names.push(m[1].trim());
  }
  return names;
}

// configDir/projects 아래에서 <sessionId>.jsonl 을 찾는다. 없으면 null.
export function findTranscript(configDir, sessionId, maxDepth = 3) {
  if (!configDir || !sessionId) return null;
  const target = `${sessionId}.jsonl`;
  const walk = (dir, depth) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return null; }
    for (const e of entries) {
      if (e.isFile() && e.name === target) return path.join(dir, e.name);
    }
    if (depth >= maxDepth) return null;
    for (const e of entries) {
      if (e.isDirectory()) {
        const found = walk(path.join(dir, e.name), depth + 1);
        if (found) return found;
      }
    }
    return null;
  };
  return walk(path.join(configDir, "projects"), 0);
}

// 판정. candidates 가 비어 있으면 "strategy 가 호출되지 않음"이 일치 조건이다.
export function judgeCase({ prompt, candidates, skillCalls, commandNames = [], transcriptFound = false }) {
  if (!isExplicitSlash(prompt)) {
    const observed = skillCalls[0] ?? null;
    const match = candidates.length === 0 ? observed !== "strategy" : candidates.includes(observed);
    return {
      criteria: "tool_use_first",
      observed_skill: observed ?? "none",
      observed_via: observed ? "tool_use" : "none",
      status: "RAN",
      match,
    };
  }
  const accepted = new Set();
  for (const c of candidates) {
    accepted.add(c);
    for (const a of ALIASES[c] ?? []) accepted.add(a);
  }
  const hasAccepted = name => accepted.has(name) || (candidates.length === 0 && name === "strategy");
  const toolHit = skillCalls.find(hasAccepted);
  const injHit = commandNames.map(n => n.replace(/^\//, "")).find(hasAccepted);
  const base = { criteria: "tool_use_or_command_injection" };
  if (toolHit || injHit) {
    const matchedName = toolHit ?? injHit;
    return {
      ...base,
      observed_skill: matchedName,
      observed_via: toolHit ? "tool_use" : "command_injection",
      status: "RAN",
      match: candidates.length === 0 ? false : true,
    };
  }
  if (!transcriptFound && skillCalls.length === 0) {
    return { ...base, observed_skill: null, observed_via: null, status: "NOT_VERIFIABLE", match: null };
  }
  return {
    ...base,
    observed_skill: skillCalls[0] ?? "none",
    observed_via: skillCalls.length ? "tool_use" : "none",
    status: "RAN",
    match: candidates.length === 0 ? true : false,
  };
}

// 신뢰 경로 목록: 실행 cwd(worktree 경로)와, worktree 라면 git 공통 디렉터리의 본체 저장소 경로.
// 실측(RPL-560): worktree 에서 실행하면 CLI 는 본체 저장소 경로(/home/user/oh-my-ai)를 신뢰 키로 확인했다.
export function trustPathsFor(rootDir) {
  const real = fs.realpathSync(rootDir);
  const paths = new Set([real]);
  const r = spawnSync("git", ["-C", real, "rev-parse", "--path-format=absolute", "--git-common-dir"], { encoding: "utf8" });
  const common = (r.stdout || "").trim();
  if (r.status === 0 && common && path.basename(common) === ".git") paths.add(path.dirname(common));
  return [...paths];
}

// 임시 CLAUDE_CONFIG_DIR: 호출마다 새 디렉터리를 만들고 신뢰 항목만 둔다. 사용자 설정·자격증명은 복사하지 않는다.
// 호출자가 끝나면 fs.rmSync 로 지운다(main 의 finally 에서 케이스 단위로 처리).
export function makeIsolatedConfig(rootDirs) {
  const roots = Array.isArray(rootDirs) ? rootDirs : [rootDirs];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rpl560-claude-cfg-"));
  const projects = {};
  for (const p of roots) projects[p] = { hasTrustDialogAccepted: true };
  fs.writeFileSync(path.join(dir, ".claude.json"), JSON.stringify({ projects }, null, 2) + "\n", { mode: 0o600 });
  return dir;
}

// 모델 최종 응답 텍스트(assistant text 블록을 순서대로 이어 붙임). 없으면 result 메시지의 result 필드.
export function extractResponseText(text) {
  const parts = [];
  let resultText = null;
  for (const line of String(text).split(/\r?\n/)) {
    if (!line.trim()) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { continue; }
    if (msg?.type === "result" && typeof msg.result === "string") resultText = msg.result;
    const content = msg?.message?.content;
    if (msg?.type !== "assistant" || !Array.isArray(content)) continue;
    for (const block of content) {
      if (block?.type === "text" && typeof block.text === "string") parts.push(block.text);
    }
  }
  return (parts.join("\n") || resultText || "").trim();
}

export const RESPONSE_EXCERPT_CHARS = 300;
export const TRUST_WARNING_RE = /has not been trusted/;

function runOne(prompt, { configDir }) {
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
    const env = configDir ? { ...process.env, CLAUDE_CONFIG_DIR: configDir } : process.env;
    const child = spawn("claude", args, { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => child.kill("SIGTERM"), TIMEOUT_MS);
    child.stdout.on("data", d => { stdout += d; });
    child.stderr.on("data", d => { stderr += d; });
    child.on("error", err => {
      clearTimeout(timer);
      resolve({ status: "NOT_RUN", reason: `spawn error: ${err.message}`, stdout: "", exitCode: null });
    });
    child.on("close", code => {
      clearTimeout(timer);
      const reason = code === null ? `timeout ${TIMEOUT_MS / 1000}s`
        : stderr.trim() ? `exit ${code}: ${stderr.trim().slice(0, 300)}` : `exit ${code}`;
      resolve({ status: "RAN", stdout, stderr, exitCode: code, reason });
    });
  });
}

function argValue(argv, name) {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
}

async function main(argv) {
  const onlyArg = argValue(argv, "--only");
  const only = onlyArg ? new Set(onlyArg.split(",").map(s => s.trim()).filter(Boolean)) : null;
  const casesPath = path.resolve(argValue(argv, "--cases") || path.join(evalDir, "cases.json"));
  const utcDate = new Date().toISOString().slice(0, 10);
  const outFile = argValue(argv, "--out") || path.join(evalDir, "results", `${utcDate}-haiku.json`);
  const useUserConfig = argv.includes("--use-user-config");

  const cases = JSON.parse(fs.readFileSync(casesPath, "utf8"));
  const selected = only ? cases.filter(c => only.has(c.id)) : cases;

  const cliVersion = spawnSync("claude", ["--version"], { encoding: "utf8" });
  const claudeVersion = (cliVersion.stdout || "").trim() || "UNKNOWN";

  const trustPaths = trustPathsFor(root);
  const userConfigDir = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude");
  const results = [];
  for (const c of selected) {
    // 시도(케이스)마다 새 임시 설정 디렉터리를 만들고, 이 케이스가 끝나면 바로 지운다.
    const configDir = useUserConfig ? undefined : makeIsolatedConfig(trustPaths);
    const startedAt = new Date().toISOString();
    let r;
    let parsed;
    let commandNames = [];
    let transcriptState = "not_read";
    try {
      r = await runOne(c.prompt, { configDir });
      parsed = parseStream(r.stdout || "");
      if (isExplicitSlash(c.prompt)) {
        const tPath = findTranscript(configDir || userConfigDir, parsed.sessionId);
        if (tPath) {
          commandNames = extractCommandNames(fs.readFileSync(tPath, "utf8"));
          transcriptState = "found";
        } else {
          transcriptState = "missing";
        }
      }
    } finally {
      if (configDir) fs.rmSync(configDir, { recursive: true, force: true });
    }
    const judged = r.status !== "RAN"
      ? { status: "NOT_RUN", observed_skill: null, observed_via: null, match: null, criteria: null }
      : judgeCase({
        prompt: c.prompt,
        candidates: c.candidates,
        skillCalls: parsed.skillCalls,
        commandNames,
        transcriptFound: transcriptState === "found",
      });
    const expected = c.candidates.length === 0 ? "none" : c.candidates.join("|");
    results.push({
      id: c.id,
      prompt: c.prompt,
      expected_candidates: c.candidates,
      expected_action: c.expected_action,
      observed_skill: judged.observed_skill,
      observed_via: judged.observed_via,
      skill_calls: parsed.skillCalls,
      command_names: commandNames,
      transcript: transcriptState,
      criteria: judged.criteria,
      status: judged.status,
      match: judged.match,
      started_at: startedAt,
      exit_code: r.exitCode ?? null,
      reason: r.exitCode === 0 ? null : r.reason ?? null,
      expected_label: expected,
      response_excerpt: extractResponseText(r.stdout || "").slice(0, RESPONSE_EXCERPT_CHARS),
      trust_warning: TRUST_WARNING_RE.test(r.stderr || ""),
    });
    process.stderr.write(`${c.id} observed=${judged.observed_skill ?? "null"} via=${judged.observed_via ?? "null"} expected=${expected} match=${judged.match} status=${judged.status} trust_warning=${TRUST_WARNING_RE.test(r.stderr || "")}\n`);
  }

  const doc = {
    run_utc: new Date().toISOString(),
    model: MODEL,
    cli_version: claudeVersion,
    criteria_version: CRITERIA_VERSION,
    criteria_note: "v1(이전 결과 파일에는 필드 없음): 모든 케이스 첫 Skill tool_use 만 집계. v2: 명시 슬래시 케이스는 tool_use 또는 transcript command-name 주입 중 하나면 호출. 자연어 케이스는 v1 과 같음.",
    cases_file: path.relative(root, casesPath),
    isolated_config: !useUserConfig,
    isolated_config_scope: useUserConfig ? "user" : "per_attempt",
    trust_paths: useUserConfig ? null : trustPaths,
    command: `claude -p "<prompt>" --model ${MODEL} --output-format stream-json --verbose --max-turns 2 --allowedTools Skill`,
    timeout_seconds: TIMEOUT_MS / 1000,
    attempts_per_case: 1,
    results,
  };
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.writeFileSync(outFile, JSON.stringify(doc, null, 2) + "\n");
  console.log(`wrote ${path.relative(root, outFile)} (${results.length} case(s))`);
  const notRun = results.filter(r => r.status === "NOT_RUN").length;
  process.exit(notRun > 0 ? 1 : 0);
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  await main(process.argv);
}
