// Pre-start check of the global Codex instructions (AGENTS.md) that the child Codex process will load.
// It only proves the file is present, complete and UTF-8 text. It does NOT prove Codex actually loaded it.
import fsDefault from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";

// Required sections. One place only: PR 842 may confirm the final list; change it there.
// Matched by the line prefix "## <name>" (outside code fences).
export const REQUIRED_INSTRUCTION_SECTIONS = Object.freeze([
  "대화 규칙", "Core 플랫폼 계약", "spec·결정·세션", "실행 장애 복구", "Execution Policy",
  "Git / GitHub 작업 원칙", "문서 산출물 추적 정책", "품질 기준", "스킬 사용 로그",
]);

// Line prefixes that must start some line (from the size contract MUST_KEEP_LINES, PR 842).
export const REQUIRED_INSTRUCTION_LINE_PREFIXES = Object.freeze([
  "  - **보고만 하는 병합", "    - Owner 확인 대상은 ",
]);

export const MAX_INSTRUCTION_BYTES = 1024 * 1024;
const HARNESS_FILE = fileURLToPath(new URL("../../AGENTS.md", import.meta.url));

// Same env lookup the child gets: CODEX_HOME, else HOME/.codex, else the OS home. Windows keys are case-insensitive.
export function resolveCodexHome(spawnEnv, { platform = process.platform, homedir = os.homedir } = {}) {
  const pick = key => {
    if (platform !== "win32") return spawnEnv[key];
    const hit = Object.keys(spawnEnv).find(name => name.toUpperCase() === key);
    return hit === undefined ? undefined : spawnEnv[hit];
  };
  const codexHome = pick("CODEX_HOME");
  if (typeof codexHome === "string" && codexHome !== "") return codexHome;
  const home = pick("HOME");
  if (typeof home === "string" && home !== "") return path.join(home, ".codex");
  return path.join(homedir(), ".codex");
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
  if (buf.toString("utf8").trim() === "") return { state: "EMPTY" };
  return { state: "OK", buf };
}

// Codex uses AGENTS.override.md when it has content, otherwise AGENTS.md.
function chooseFile(fs, dir) {
  const override = loadCandidate(fs, path.join(dir, "AGENTS.override.md"));
  if (override.state === "OK" || override.state === "TOO_LARGE") {
    return { name: "AGENTS.override.md", ...override };
  }
  // An override that exists but cannot be read is a failure, not a silent fallback.
  if (override.state === "MISSING" && fsExists(fs, path.join(dir, "AGENTS.override.md"))) {
    return { name: "AGENTS.override.md", state: "MISSING" };
  }
  return { name: "AGENTS.md", ...loadCandidate(fs, path.join(dir, "AGENTS.md")) };
}

function fsExists(fs, file) {
  try { fs.lstatSync(file); return true; } catch (error) { return error?.code !== "ENOENT"; }
}

// Heading scan that ignores "## " lines inside code fences. Returns [{ title, bodyStart, bodyEnd }] (line indexes).
export function scanSections(text) {
  const lines = text.split(/\r?\n/);
  const heads = [];
  let fence = null;
  lines.forEach((line, index) => {
    const fenceMatch = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1][0];
      if (fence === null) fence = marker; else if (fence === marker) fence = null;
      return;
    }
    if (fence === null && line.startsWith("## ")) heads.push({ title: line.slice(3).trimEnd(), index });
  });
  return heads.map((head, i) => ({
    title: head.title,
    body: lines.slice(head.index + 1, i + 1 < heads.length ? heads[i + 1].index : lines.length).join("\n"),
  }));
}

// Returns the names of required sections that are absent or have an empty body.
export function missingSections(text) {
  const sections = scanSections(text);
  return REQUIRED_INSTRUCTION_SECTIONS.filter(name => {
    const hit = sections.find(section => section.title === name || section.title.startsWith(`${name} `));
    return !hit || hit.body.trim() === "";
  });
}

// Returns the required line prefixes that no line starts with.
export function missingLinePrefixes(text) {
  const lines = text.split(/\r?\n/);
  return REQUIRED_INSTRUCTION_LINE_PREFIXES.filter(prefix => !lines.some(line => line.startsWith(prefix)));
}

function sha256(buf) { return createHash("sha256").update(buf).digest("hex"); }

// Returns { status: "READY", file, sha256, matchesHarness } or { status: "BLOCKED", code, file?, missing?, truncated? }.
export function checkCodexInstructions(spawnEnv, deps = {}) {
  const fs = deps.fs || fsDefault;
  const dir = resolveCodexHome(spawnEnv, { platform: deps.platform, homedir: deps.homedir });
  const chosen = chooseFile(fs, dir);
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
  const missing = [...missingSections(text), ...missingLinePrefixes(text)];
  if (missing.length > 0) {
    return { status: "BLOCKED", code: "INSTRUCTIONS_INCOMPLETE", file: chosen.name, missing };
  }
  let harness = null;
  try { harness = fs.readFileSync(deps.harnessFile || HARNESS_FILE); } catch { harness = null; }
  if (harness) {
    const harnessText = harness.toString("utf8");
    const cut = text.trimEnd();
    if (cut.length < harnessText.trimEnd().length && harnessText.startsWith(cut)) {
      return { status: "BLOCKED", code: "INSTRUCTIONS_INCOMPLETE", file: chosen.name, missing: [], truncated: true };
    }
  }
  return { status: "READY", file: chosen.name, sha256: sha256(chosen.buf),
    matchesHarness: harness ? Buffer.compare(harness, chosen.buf) === 0 : null };
}
