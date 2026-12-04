#!/usr/bin/env node
// RPL-261 advisory: 남에게 주는 프롬프트(codex-*.md, *prompt*.md)를 쓰거나 고칠 때
// "Preflight: senior" 표시, 병렬 분할 지시, 시간 제한 지시가 빠졌으면 경고한다.
// 차단하지 않는다(additionalContext만 반환). 입력이 깨졌거나 검사가 실패하면 null을 반환해 조용히 통과한다(fail-open).
// 파일 내용은 경고에 복사하지 않는다. 경고에는 파일 이름만 쓴다.
import fs from "node:fs";
import path from "node:path";

const PROMPT_FILE_NAME = /^(?:codex-.*|.*prompt.*)\.md$/iu;
const MAX_PROMPT_BYTES = 1024 * 1024;
const CHECKS = [
  { label: "Preflight: senior 표시", pattern: /Preflight:\s*senior/iu },
  { label: "병렬 분할 지시", pattern: /병렬|parallel/iu },
  // 단순한 "분"은 "병렬 분할"의 분에도 걸리므로 쓰지 않는다. 숫자+단위, "N분 이내", 중단, 시간 제한 표현만 인정한다.
  { label: "시간 제한(목표·중단 시점)", pattern: /\d+\s*(?:분|min)|분\s*(?:이내|내|안)|중단|시간\s*제한/iu },
];
// Claude Write/Edit는 file_path, Codex apply_patch는 patch 본문의 Add/Update File 줄에 경로가 있다.
const CODEX_PATCH_FILE = /^\*\*\* (?:Add|Update) File: (.+?)\s*$/gmu;

function targetFiles(event) {
  const toolName = String(event?.tool_name ?? "");
  const input = event?.tool_input && typeof event.tool_input === "object" ? event.tool_input : {};
  if (toolName === "Write" || toolName === "Edit") {
    return typeof input.file_path === "string" ? [input.file_path] : [];
  }
  if (toolName === "apply_patch" && typeof input.command === "string") {
    return [...input.command.matchAll(CODEX_PATCH_FILE)].map(match => match[1]);
  }
  return [];
}

// 파일 하나를 못 읽어도(삭제된 파일 등) 같은 패치의 다른 파일 검사는 계속한다.
function readPromptFile(file, cwd) {
  try {
    const resolved = path.resolve(cwd, file);
    const stat = fs.statSync(resolved);
    if (!stat.isFile() || stat.size > MAX_PROMPT_BYTES) return null;
    return fs.readFileSync(resolved, "utf8");
  } catch {
    return null;
  }
}

/** Returns a hook output object with additionalContext, or null when nothing to warn. Never throws. */
export function evaluatePromptPreflightHook(rawInput) {
  try {
    const event = JSON.parse(rawInput);
    const cwd = typeof event?.cwd === "string" && event.cwd ? event.cwd : process.cwd();
    const warnings = [];
    for (const file of targetFiles(event)) {
      const name = path.basename(file);
      if (!PROMPT_FILE_NAME.test(name)) continue;
      const text = readPromptFile(file, cwd);
      if (text === null) continue;
      const missing = CHECKS.filter(check => !check.pattern.test(text)).map(check => check.label);
      if (missing.length > 0) {
        warnings.push(`[Prompt Preflight 경고] ${name}: 빠진 항목은 ${missing.join(", ")}입니다. `
          + "남에게 주는 프롬프트는 senior Prompt Preflight를 1회 거친 뒤 \"Preflight: senior 1회 완료\", 병렬 분할, 테스트는 1회, 시간 제한(목표·중단 시점)을 넣고 건네세요. 차단하지 않는 안내입니다.");
      }
    }
    if (warnings.length === 0) return null;
    return { hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: warnings.join("\n") } };
  } catch {
    return null; // Advisory failure must never block the tool call.
  }
}
