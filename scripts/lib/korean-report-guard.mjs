// RPL-337: 사람에게 하는 보고는 한국어여야 한다(RPL-326). Stop 훅에서 마지막 응답이 영어 위주면 한 번 다시 쓰게 한다.
// 어떤 오류든 fail-open(null 반환)이다. 같은 턴에서 재차단하지 않도록 stop_hook_active 가 true 면 통과시킨다.
import fs from "node:fs";

export const DEFAULT_MIN_LATIN = 200;
export const DEFAULT_MAX_HANGUL_RATIO = 0.3;
export const BLOCK_REASON = "보고는 한국어로 다시 쓰세요 (RPL-326). 코드·식별자는 그대로 두고 설명 문장만 한국어로. 로그·원문 인용은 코드 블록으로 감싸세요.";

const TRANSCRIPT_TAIL_BYTES = 2 * 1024 * 1024;

export function stripNonProse(text) {
  return String(text)
    .replace(/```[\s\S]*?(```|$)/g, " ")
    .replace(/~~~[\s\S]*?(~~~|$)/g, " ")
    .replace(/`[^`\n]*`/g, " ")
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, " ")
    .replace(/^\s*\|.*\|\s*$/gm, " ")
    .replace(/^[ \t]*>.*$/gm, " ")
    .replace(/[|*#>_~=-]{2,}/g, " ")
    // 경로·식별자류 토큰: 구분자(/ . : _ @ #)나 숫자를 품은 토큰, camelCase, 대문자 약어, 16진 SHA
    .replace(/\S*[\\/_@#:]\S*/g, " ")
    .replace(/\b[A-Za-z]+\.[A-Za-z0-9]+\b/g, " ")
    .replace(/\b[A-Za-z]*\d[A-Za-z0-9]*\b/g, " ")
    .replace(/\b[a-z]+[A-Z][A-Za-z]*\b/g, " ")
    .replace(/\b[A-Z]{2,}\b/g, " ")
    .replace(/\b[0-9a-f]{7,40}\b/gi, " ");
}

export function countScripts(text) {
  const prose = stripNonProse(text);
  const hangul = (prose.match(/[\uAC00-\uD7A3]/g) || []).length;
  const latin = (prose.match(/[A-Za-z]/g) || []).length;
  return { hangul, latin };
}

export function isEnglishDominant(text, { minLatin = DEFAULT_MIN_LATIN, maxHangulRatio = DEFAULT_MAX_HANGUL_RATIO } = {}) {
  const { hangul, latin } = countScripts(text);
  if (latin < minLatin) return false;
  return hangul / (hangul + latin) < maxHangulRatio;
}

function textOfContent(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.filter((b) => b && b.type === "text" && typeof b.text === "string").map((b) => b.text).join("\n");
}

// 마지막 assistant 메시지 하나(연속된 assistant 줄은 합친다)의 text 블록만 읽는다.
export function lastAssistantTextFromTranscript(transcriptPath) {
  const fd = fs.openSync(transcriptPath, "r");
  let raw;
  try {
    const size = fs.fstatSync(fd).size;
    const start = Math.max(0, size - TRANSCRIPT_TAIL_BYTES);
    const buf = Buffer.alloc(size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    raw = buf.toString("utf8");
    if (start > 0) raw = raw.slice(raw.indexOf("\n") + 1);
  } finally {
    fs.closeSync(fd);
  }
  const parts = [];
  for (const line of raw.split("\n").reverse()) {
    if (!line.trim()) continue;
    let entry;
    try { entry = JSON.parse(line); } catch { continue; }
    const role = entry?.message?.role ?? entry?.role ?? entry?.type;
    if (role === "assistant") {
      const text = textOfContent(entry?.message?.content ?? entry?.content);
      if (text) parts.unshift(text);
      continue;
    }
    // 뒤에서부터 읽으며 assistant text 를 모으다가 user 항목(실제 입력이든 tool_result든)을 만나면 멈춘다.
    // 즉 마지막 user/tool_result 이후의 assistant text 만 평가한다. 모은 텍스트가 없을 때만 user 항목을 건너뛴다.
    if (role === "user" && parts.length) break;
  }
  return parts.join("\n");
}

export function evaluateKoreanReportGuard(input, env = process.env) {
  try {
    if (env.HARNESS_REPORT_LANG === "any") return null;
    const event = typeof input === "string" ? JSON.parse(input) : input;
    if (!event || typeof event !== "object" || Array.isArray(event)) return null;
    if (event.stop_hook_active === true) return null;
    let text = typeof event.last_assistant_message === "string" ? event.last_assistant_message : "";
    if (!text && typeof event.transcript_path === "string" && event.transcript_path) {
      text = lastAssistantTextFromTranscript(event.transcript_path);
    }
    if (!text) return null;
    const minLatin = Number.parseInt(env.HARNESS_REPORT_MIN_LATIN, 10);
    const ratio = Number.parseFloat(env.HARNESS_REPORT_MAX_HANGUL_RATIO);
    const options = {
      minLatin: Number.isFinite(minLatin) && minLatin > 0 ? minLatin : DEFAULT_MIN_LATIN,
      maxHangulRatio: Number.isFinite(ratio) && ratio > 0 && ratio <= 1 ? ratio : DEFAULT_MAX_HANGUL_RATIO,
    };
    return isEnglishDominant(text, options) ? { decision: "block", reason: BLOCK_REASON } : null;
  } catch {
    return null;
  }
}
