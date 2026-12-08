// RPL-389: Owner가 질문 박스(AskUserQuestion)로 확정한 결정 중, 결정 로그에 아직 기록되지 않은 것을 user-local 큐에 모은다.
// 훅(PostToolUse·UserPromptSubmit·Stop)은 큐가 비어 있지 않으면 알리기만 한다(advisory). 막지 않는다.
// 저장하는 것: 질문 헤더, 요약(120자 이내), 질문 전문의 SHA-256, 선택 라벨, 시각, 저장소 이름. 질문 전문·자유 입력 메모·비밀값 형태 문자열은 저장하지 않는다.
import crypto from "node:crypto";
import path from "node:path";
import { spawnSync } from "node:child_process";
import {
  publishUserLocalStateAtomically,
  readUserLocalState,
  resolveUserLocalStateLocation,
  UserLocalStateError,
  withPhysicalStateLock,
} from "./user-local-state.mjs";

export const DECISION_QUEUE_FILE = "decisions/pending.json";
export const DECISION_LOG_BASENAME = "decision-log.md";
const QUEUE_VERSION = 1;
const MAX_ITEMS = 100;
const SUMMARY_MAX = 120;
const HEADER_MAX = 40;
const FREE_TEXT_LABEL = "(자유 입력)";
const REDACTED_SUMMARY = "(비밀값처럼 보여 요약 생략)";
const COMMIT_RECENT_SECONDS = 120;
const GIT_TIMEOUT_MS = 1500;
// 비밀값으로 보이는 패턴. 걸리면 요약·헤더를 저장하지 않는다(보수적으로 생략).
const SECRET_LIKE = /(sk-[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9]{8,}|AKIA[0-9A-Z]{12,}|xox[baprs]-|bearer\s+\S+|passw(or)?d|비밀번호|비밀값|secret|api[_-]?key|access[_-]?token|private[_-]?key)/i;

/** Record answered AskUserQuestion items. Unanswered or unreadable items are skipped. Never throws. */
export function recordOwnerDecisions(cwd, toolInput, toolResponse) {
  const answered = answeredEntries(toolInput, toolResponse);
  if (answered.length === 0) return { recorded: 0, errorCode: null };
  const repo = repoName(cwd);
  const entries = answered.map(entry => ({ ...entry, repo }));
  try {
    const location = queueLocation(cwd);
    return withPhysicalStateLock(location, () => {
      const queue = readQueue(location);
      const now = new Date().toISOString();
      let recorded = 0;
      for (const entry of entries) {
        const duplicate = queue.items.some(item => item.question_hash === entry.question_hash && item.answer_label === entry.answer_label);
        if (duplicate) continue;
        queue.items.push({ ...entry, recorded_at: now });
        recorded += 1;
      }
      if (recorded > 0) {
        queue.items = queue.items.slice(-MAX_ITEMS);
        publishUserLocalStateAtomically(location, serialize(queue));
      }
      return { recorded, errorCode: null };
    });
  } catch (error) {
    return { recorded: 0, errorCode: errorCodeOf(error) };
  }
}

/** Read-only pending view. Any failure reads as an empty queue (fail-open). */
export function pendingOwnerDecisions(cwd) {
  try {
    const location = queueLocation(cwd);
    const queue = readQueue(location);
    const headers = [...new Set(queue.items.map(item => item.header).filter(Boolean))];
    return { count: queue.items.length, headers, items: queue.items.map(stripForView), errorCode: null };
  } catch (error) {
    if (isNoRepository(error)) return { count: 0, headers: [], items: [], errorCode: null };
    return { count: 0, headers: [], items: [], errorCode: errorCodeOf(error) };
  }
}

/** Empty the queue. Used by the manual command and by a verified decision-log commit or push. */
export function clearOwnerDecisions(cwd) {
  try {
    const location = queueLocation(cwd);
    return withPhysicalStateLock(location, () => {
      publishUserLocalStateAtomically(location, serialize({ version: QUEUE_VERSION, items: [] }));
      return { cleared: true, errorCode: null };
    });
  } catch (error) {
    if (isNoRepository(error)) return { cleared: false, errorCode: null };
    return { cleared: false, errorCode: errorCodeOf(error) };
  }
}

/** Advisory line for UserPromptSubmit and Stop. Empty string when nothing is pending. */
export function formatDecisionNotice(pending) {
  if (!pending || pending.count < 1) return "";
  const shown = pending.headers.slice(0, 5).join(", ") || "(헤더 없음)";
  const more = pending.headers.length > 5 ? ` 외 ${pending.headers.length - 5}개` : "";
  return `기록 안 된 Owner 결정 ${pending.count}개: ${shown}${more}. 제품 docs 레포 결정 로그에 한 줄씩 기록한다.`;
}

/**
 * Decide whether a finished Bash command verifiably published decision-log.md.
 * Anything ambiguous (cd/-C redirection, extra refspecs, no reflog baseline,
 * interrupted, stale commit) returns false so the queue is not cleared.
 */
export function bashPublishedDecisionLog(input) {
  const command = typeof input?.tool_input?.command === "string" ? input.tool_input.command : "";
  const cwd = typeof input?.cwd === "string" && input.cwd ? input.cwd : process.cwd();
  if (input?.tool_response?.interrupted === true) return false;
  if (!/(^|[;&|\s])git\s+(commit|push)\b/.test(command)) return false;
  // Commands that may point git at another checkout are ambiguous: do not clear.
  if (/(^|\s)cd\s|\s-C\s|--git-dir|--work-tree|\$\(|`/.test(command)) return false;
  const segment = command.match(/git\s+(commit|push)\b([^;&|\n]*)/);
  if (!segment) return false;
  if (segment[1] === "commit") return headCommitTouchesDecisionLog(cwd);
  return pushedRangeTouchesDecisionLog(cwd, segment[2]);
}

/** Tool-level entry used by the hook dispatcher. Fail-open: returns a no-op on any unexpected error. */
export function decisionQueuePostToolUse(input) {
  const toolName = input?.tool_name;
  const cwd = typeof input?.cwd === "string" && input.cwd ? input.cwd : process.cwd();
  if (toolName === "AskUserQuestion") {
    recordOwnerDecisions(cwd, input.tool_input, input.tool_response);
    return {};
  }
  if (toolName === "Bash" && bashPublishedDecisionLog(input)) {
    clearOwnerDecisions(cwd);
  }
  return {};
}

// ---- internals ----

function answeredEntries(toolInput, toolResponse) {
  const questions = Array.isArray(toolInput?.questions) ? toolInput.questions : [];
  const answers = answerMap(toolResponse);
  const entries = [];
  for (const item of questions) {
    if (!item || typeof item.question !== "string") continue;
    const raw = answers.get(item.question);
    if (raw === undefined) continue;
    const values = Array.isArray(raw) ? raw : [raw];
    const labels = [...new Set(values.map(value => answerLabel(value, item.options)).filter(Boolean))];
    for (const label of labels) {
      entries.push({
        header: safeText(item.header, HEADER_MAX),
        summary: safeText(item.question, SUMMARY_MAX),
        question_hash: sha256(normalizeSpace(item.question)),
        answer_label: label,
      });
    }
  }
  return entries;
}

function answerMap(toolResponse) {
  let response = toolResponse;
  if (typeof response === "string") {
    try { response = JSON.parse(response); } catch { return new Map(); }
  }
  const answers = response?.answers;
  const map = new Map();
  if (answers && typeof answers === "object" && !Array.isArray(answers)) {
    for (const [question, value] of Object.entries(answers)) map.set(question, value);
  } else if (Array.isArray(answers)) {
    for (const item of answers) {
      if (item && typeof item.question === "string") map.set(item.question, item.answer ?? item.answers);
    }
  }
  return map;
}

// 선택지 라벨과 일치하는 값만 라벨로 쓴다. 일치하지 않는 값(직접 입력)은 내용을 저장하지 않는다.
function answerLabel(value, options) {
  if (typeof value !== "string") return null;
  const trimmed = normalizeSpace(value);
  if (!trimmed) return null;
  const option = Array.isArray(options)
    ? options.find(candidate => candidate && typeof candidate.label === "string" && normalizeSpace(candidate.label).toLowerCase() === trimmed.toLowerCase())
    : null;
  return option ? normalizeSpace(option.label).slice(0, 60) : FREE_TEXT_LABEL;
}

function safeText(value, max) {
  const text = normalizeSpace(value);
  if (!text) return "";
  if (SECRET_LIKE.test(text)) return max === HEADER_MAX ? "(생략)" : REDACTED_SUMMARY;
  return Array.from(text).slice(0, max).join("");
}

// 저장소 이름만 남긴다(경로·원격 URL은 저장하지 않는다).
function repoName(cwd) {
  const top = git(cwd, ["rev-parse", "--show-toplevel"])?.trim();
  return top ? path.basename(top) : "";
}

function stripForView(item) {
  return { header: item.header, summary: item.summary, answer_label: item.answer_label, repo: item.repo ?? "", recorded_at: item.recorded_at };
}

function queueLocation(cwd) {
  return resolveUserLocalStateLocation(cwd, DECISION_QUEUE_FILE);
}

function readQueue(location) {
  const text = readUserLocalState(location);
  if (text === null) return { version: QUEUE_VERSION, items: [] };
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new UserLocalStateError("decision_queue_corrupt", "Pending decision queue is not valid JSON; it was preserved.", error);
  }
  if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.items)) {
    throw new UserLocalStateError("decision_queue_corrupt", "Pending decision queue has an unexpected shape; it was preserved.");
  }
  return { version: QUEUE_VERSION, items: parsed.items.filter(item => item && typeof item === "object") };
}

function serialize(queue) {
  return `${JSON.stringify({ version: QUEUE_VERSION, items: queue.items ?? [] }, null, 2)}\n`;
}

function sha256(value) {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function normalizeSpace(value) {
  return String(value ?? "").replace(/\s+/g, " ").trim();
}

function isNoRepository(error) {
  return error instanceof UserLocalStateError
    && ["repository_context_missing", "repository_identity_unavailable"].includes(error.code);
}

function errorCodeOf(error) {
  return error instanceof UserLocalStateError && typeof error.code === "string" ? error.code : "decision_queue_failed";
}

function git(cwd, args) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8", timeout: GIT_TIMEOUT_MS });
  if (result.error || result.status !== 0) return null;
  return result.stdout;
}

function touchesDecisionLog(paths) {
  return paths.some(file => path.posix.basename(file.trim()) === DECISION_LOG_BASENAME);
}

function headCommitTouchesDecisionLog(cwd) {
  const time = git(cwd, ["log", "-1", "--format=%ct", "HEAD"]);
  if (time === null) return false;
  const ageSeconds = Date.now() / 1000 - Number(time.trim());
  if (!Number.isFinite(ageSeconds) || ageSeconds < -5 || ageSeconds > COMMIT_RECENT_SECONDS) return false;
  const files = git(cwd, ["show", "--name-only", "--format=", "HEAD"]);
  return files !== null && touchesDecisionLog(files.split("\n"));
}

// git push 인자는 플래그·원격·현재 브랜치 이름만 허용한다. 그 밖의 refspec은 판정 불가로 본다.
function pushedRangeTouchesDecisionLog(cwd, args) {
  const branch = git(cwd, ["rev-parse", "--abbrev-ref", "HEAD"])?.trim();
  if (!branch || branch === "HEAD") return false;
  const positional = args.trim().split(/\s+/).filter(token => token && !token.startsWith("-"));
  // 허용: 원격 이름, 현재 브랜치, HEAD, 같은 이름의 refspec(HEAD:<branch>, <branch>:<branch>). 다른 대상이면 판정하지 않는다.
  const allowedTokens = new Set(["origin", branch, "HEAD", `HEAD:${branch}`, `${branch}:${branch}`]);
  if (!positional.every(token => allowedTokens.has(token))) return false;
  const before = git(cwd, ["rev-parse", "-q", "--verify", "@{u}@{1}"])?.trim();
  const after = git(cwd, ["rev-parse", "-q", "--verify", "@{u}"])?.trim();
  if (!before || !after || before === after) return false;
  const files = git(cwd, ["diff", "--name-only", before, after]);
  return files !== null && touchesDecisionLog(files.split("\n"));
}
