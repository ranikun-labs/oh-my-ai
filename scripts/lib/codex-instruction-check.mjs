// Pre-start check of the global Codex instructions (AGENTS.md) that the child Codex process will load.
// It proves only that the file exists and is complete: UTF-8 text with the required sections and lines, not a
// truncated copy. It does NOT prove Codex actually loaded it.
import fsDefault from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";

// Required sections, in one place. The size contract (scripts/test-codex-agents-size.mjs, MUST_KEEP) must agree;
// scripts/test-codex-instruction-check.mjs fails when the two drift apart.
export const REQUIRED_INSTRUCTION_SECTIONS = Object.freeze([
  "대화 규칙", "Core 플랫폼 계약", "spec·결정·세션", "실행 장애 복구", "Execution Policy",
  "Git / GitHub 작업 원칙", "문서 산출물 추적 정책", "품질 기준", "스킬 사용 로그",
]);

// Line prefixes that must start some line outside code fences (the size contract MUST_KEEP_LINES).
export const REQUIRED_INSTRUCTION_LINE_PREFIXES = Object.freeze([
  "  - **보고만 하는 병합", "    - Owner 확인 대상은 ",
]);

export const MAX_INSTRUCTION_BYTES = 1024 * 1024;
const HARNESS_FILE = fileURLToPath(new URL("../../AGENTS.md", import.meta.url));

// Only ASCII whitespace counts as empty. A BOM, NBSP or ideographic space is content, so such a file is checked
// (and refused) instead of silently skipped. JS trim() and Rust trim() disagree on these characters.
const ASCII_WHITESPACE_ONLY = /^[ \t\r\n\f\v]*$/;

// Resolves the one Codex home for a run. Returns { status: "READY", dir } with an absolute dir, or a BLOCKED result
// for a relative path. The caller writes dir back into the child env, so the check, login, app-server, exec and the
// rollout read all use the same absolute path. Windows: HOME is not consulted, the OS home is used.
export function resolveCodexHome(spawnEnv, { platform = process.platform, homedir = os.homedir } = {}) {
  const P = platform === "win32" ? path.win32 : path.posix;
  const pick = key => {
    if (platform !== "win32") return spawnEnv[key];
    const hit = Object.keys(spawnEnv).find(name => name.toUpperCase() === key);
    return hit === undefined ? undefined : spawnEnv[hit];
  };
  const codexHome = pick("CODEX_HOME");
  let dir;
  if (typeof codexHome === "string" && codexHome !== "") {
    dir = codexHome;
  } else {
    const home = platform === "win32" ? undefined : pick("HOME");
    const base = typeof home === "string" && home !== "" ? home : homedir();
    dir = P.join(base, ".codex");
  }
  if (typeof dir !== "string" || !P.isAbsolute(dir)) return { status: "BLOCKED", code: "INSTRUCTIONS_MISSING" };
  return { status: "READY", dir: P.normalize(dir) };
}

// Reads one candidate. Returns { state: "OK" | "MISSING" | "EMPTY" | "TOO_LARGE", buf? }.
function loadCandidate(fs, file) {
  let st;
  try { st = fs.statSync(file); } catch { return { state: "MISSING" }; }
  if (!st.isFile()) return { state: "MISSING" };
  if (st.size > MAX_INSTRUCTION_BYTES) return { state: "TOO_LARGE" };
  let buf;
  try { buf = fs.readFileSync(file); } catch { return { state: "MISSING" }; }
  if (buf.length > MAX_INSTRUCTION_BYTES) return { state: "TOO_LARGE" };
  if (ASCII_WHITESPACE_ONLY.test(buf.toString("latin1"))) return { state: "EMPTY" };
  return { state: "OK", buf };
}

function fsExists(fs, file) {
  try { fs.lstatSync(file); return true; } catch (error) { return error?.code !== "ENOENT"; }
}

// Codex uses AGENTS.override.md when it has content, otherwise AGENTS.md.
function chooseFile(fs, dir) {
  const overridePath = path.join(dir, "AGENTS.override.md");
  const override = loadCandidate(fs, overridePath);
  if (override.state === "OK" || override.state === "TOO_LARGE") return { name: "AGENTS.override.md", ...override };
  // An override that exists but cannot be read is a failure, not a silent fallback.
  if (override.state === "MISSING" && fsExists(fs, overridePath)) return { name: "AGENTS.override.md", state: "MISSING" };
  return { name: "AGENTS.md", ...loadCandidate(fs, path.join(dir, "AGENTS.md")) };
}

// Line scan with a code-fence flag per line. A fence opens with 3+ backticks or tildes. It closes only on a line of
// the same character, at least the same length, with nothing else on the line. CRLF is normalized to LF first.
// Known limit: HTML comments are not parsed; a required line inside <!-- --> still counts.
export function scanLines(text) {
  const out = [];
  let fence = null;
  for (const line of text.replace(/\r\n/g, "\n").split("\n")) {
    if (fence === null) {
      const open = /^ {0,3}(`{3,}|~{3,})/.exec(line);
      if (open) {
        fence = { char: open[1][0], length: open[1].length };
        out.push({ line, inFence: true });
      } else {
        out.push({ line, inFence: false });
      }
    } else {
      const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
      if (close && close[1][0] === fence.char && close[1].length >= fence.length) fence = null;
      out.push({ line, inFence: true });
    }
  }
  return out;
}

// Heading titles outside code fences, each with its body text.
export function scanSections(text) {
  const lines = scanLines(text);
  const heads = [];
  lines.forEach(({ line, inFence }, index) => {
    if (!inFence && line.startsWith("## ")) heads.push({ title: line.slice(3).trimEnd(), index });
  });
  return heads.map((head, i) => ({
    title: head.title,
    body: lines.slice(head.index + 1, i + 1 < heads.length ? heads[i + 1].index : lines.length)
      .map(entry => entry.line).join("\n"),
  }));
}

// Required sections that are absent or have an empty body (ASCII whitespace only counts as empty).
export function missingSections(text) {
  const sections = scanSections(text);
  return REQUIRED_INSTRUCTION_SECTIONS.filter(name => {
    const hit = sections.find(section => section.title === name || section.title.startsWith(`${name} `));
    return !hit || ASCII_WHITESPACE_ONLY.test(hit.body);
  });
}

// Required line prefixes that no line outside code fences starts with.
export function missingLinePrefixes(text) {
  const lines = scanLines(text).filter(entry => !entry.inFence).map(entry => entry.line);
  return REQUIRED_INSTRUCTION_LINE_PREFIXES.filter(prefix => !lines.some(line => line.startsWith(prefix)));
}

function sha256(buf) { return createHash("sha256").update(buf).digest("hex"); }

// Returns { status: "READY", file, sha256, matchesHarness } or { status: "BLOCKED", code, file?, missing?, ... }.
export function checkCodexInstructions(spawnEnv, deps = {}) {
  const fs = deps.fs || fsDefault;
  const resolved = resolveCodexHome(spawnEnv, { platform: deps.platform, homedir: deps.homedir });
  if (resolved.status !== "READY") return { status: "BLOCKED", code: "INSTRUCTIONS_MISSING" };
  const chosen = chooseFile(fs, resolved.dir);
  if (chosen.state === "MISSING" || chosen.state === "EMPTY") {
    return { status: "BLOCKED", code: "INSTRUCTIONS_MISSING", file: chosen.name };
  }
  if (chosen.state === "TOO_LARGE") {
    return { status: "BLOCKED", code: "INSTRUCTIONS_INCOMPLETE", file: chosen.name, missing: [], tooLarge: true };
  }
  let text;
  try { text = new TextDecoder("utf-8", { fatal: true }).decode(chosen.buf); } catch {
    return { status: "BLOCKED", code: "INSTRUCTIONS_INCOMPLETE", file: chosen.name, missing: [], invalidUtf8: true };
  }
  const normalized = text.replace(/\r\n/g, "\n");
  const missing = [...missingSections(normalized), ...missingLinePrefixes(normalized)];
  if (missing.length > 0) {
    return { status: "BLOCKED", code: "INSTRUCTIONS_INCOMPLETE", file: chosen.name, missing };
  }
  let harness = null;
  try { harness = fs.readFileSync(deps.harnessFile || HARNESS_FILE).toString("utf8").replace(/\r\n/g, "\n"); } catch {
    harness = null;
  }
  if (harness !== null) {
    const cut = normalized.trimEnd();
    if (cut.length < harness.trimEnd().length && harness.startsWith(cut)) {
      return { status: "BLOCKED", code: "INSTRUCTIONS_INCOMPLETE", file: chosen.name, missing: [], truncated: true };
    }
  }
  return { status: "READY", file: chosen.name, sha256: sha256(chosen.buf),
    matchesHarness: harness === null ? null : harness === normalized };
}
