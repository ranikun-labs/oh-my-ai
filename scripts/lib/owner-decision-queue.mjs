// RPL-389: Owner가 질문 박스(AskUserQuestion)로 확정한 결정 중, 결정 로그에 아직 기록되지 않은 것을 user-local 큐에 모은다.
// 훅(PostToolUse·UserPromptSubmit·Stop)은 큐가 비어 있지 않으면 알리기만 한다(advisory). 막지 않는다.
// 저장하는 것: 질문 헤더, 요약(최대 120자, 120자 이하 질문은 전문이 저장된다), 질문 전문의 SHA-256, 선택 라벨, 기록 시각, 저장소 이름.
// 자유 입력 메모 전문과 비밀값 형태 문자열은 저장하지 않는다.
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
const LABEL_MAX = 60;
const FREE_TEXT_LABEL = "(자유 입력)";
const REDACTED_SUMMARY = "(비밀값처럼 보여 요약 생략)";
const REDACTED_HEADER = "(생략)";
const COMMIT_RECENT_SECONDS = 120;
const GIT_TIMEOUT_MS = 1500;
// 비밀값으로 보이는 패턴. 걸리면 헤더·요약·라벨을 저장하지 않는다(보수적으로 생략).
const SECRET_LIKE = /(sk-[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9]{8,}|AKIA[0-9A-Z]{12,}|xox[baprs]-|bearer\s+\S+|passw(or)?d|비밀번호|비밀값|secret|api[_-]?key|access[_-]?token|private[_-]?key)/i;
const PUSH_FAILURE = /rejected|error:|failed|fatal:/i;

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

/**
 * RPL-555: read-only approval evidence for reuse checks (owner-handoff-decision.findPriorOwnerApproval).
 * Returns the pending items with question_hash, which the view above strips. Any failure reads as an empty list (fail-open:
 * the caller then asks, which is the safe side). Never writes.
 */
export function approvalEvidenceOwnerDecisions(cwd) {
  try {
    return readQueue(queueLocation(cwd)).items.map(item => ({
      header: item.header,
      question_hash: item.question_hash,
      answer_label: item.answer_label,
      repo: item.repo ?? "",
      recorded_at: item.recorded_at,
    }));
  } catch {
    return [];
  }
}

/** Same normalization and hash as recordOwnerDecisions. Exported so tests can prove the two stay in sync. */
export function ownerQuestionHash(question) {
  return sha256(normalizeSpace(question));
}

/**
 * Clear the queue. Without beforeMs it empties everything (manual command).
 * With beforeMs it removes only items recorded strictly before that instant (verified commit or push).
 * Known limit: a partial decision-log commit still clears every earlier item; per-decision matching is not done.
 */
export function clearOwnerDecisions(cwd, beforeMs) {
  try {
    const location = queueLocation(cwd);
    return withPhysicalStateLock(location, () => {
      const queue = readQueue(location);
      const kept = typeof beforeMs === "number"
        ? queue.items.filter(item => !(Date.parse(item.recorded_at) < beforeMs))
        : [];
      publishUserLocalStateAtomically(location, serialize({ version: QUEUE_VERSION, items: kept }));
      return { cleared: true, remaining: kept.length, errorCode: null };
    });
  } catch (error) {
    if (isNoRepository(error)) return { cleared: false, remaining: 0, errorCode: null };
    return { cleared: false, remaining: 0, errorCode: errorCodeOf(error) };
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
 * Return the cutoff instant (ms) when this finished Bash command verifiably published decision-log.md, else null.
 * Commit: the output must print the new commit's short SHA, that SHA must be HEAD, the HEAD reflog entry must be a commit,
 * and HEAD must touch decision-log.md. Cutoff = committer time of that commit.
 * Push: the output must not show a failure, the upstream reflog's last entry must be "update by push", and the pushed range
 * must touch decision-log.md. Cutoff = that push time.
 * Anything ambiguous returns null so the queue is not cleared.
 */
export function bashPublishedDecisionLog(input) {
  const command = typeof input?.tool_input?.command === "string" ? input.tool_input.command : "";
  const cwd = typeof input?.cwd === "string" && input.cwd ? input.cwd : process.cwd();
  const response = input?.tool_response && typeof input.tool_response === "object" ? input.tool_response : {};
  const stdout = typeof response.stdout === "string" ? response.stdout : "";
  const stderr = typeof response.stderr === "string" ? response.stderr : "";
  if (response.interrupted === true) return null;
  if (!/(^|[;&|\s])git\s+(commit|push)\b/.test(command)) return null;
  // Commands that may point git at another checkout are ambiguous: do not clear.
  if (/(^|\s)cd\s|\s-C\s|--git-dir|--work-tree|\$\(|`/.test(command)) return null;
  const segment = command.match(/git\s+(commit|push)\b([^;&|\n]*)/);
  if (!segment) return null;
  if (segment[1] === "commit") return verifiedCommitCutoff(cwd, stdout);
  return verifiedPushCutoff(cwd, segment[2], stderr);
}

/** Tool-level entry used by the hook dispatcher. Fail-open: returns a no-op on any unexpected error. */
export function decisionQueuePostToolUse(input) {
  const toolName = input?.tool_name;
  const cwd = typeof input?.cwd === "string" && input.cwd ? input.cwd : process.cwd();
  if (toolName === "AskUserQuestion") {
    recordOwnerDecisions(cwd, input.tool_input, input.tool_response);
    return {};
  }
  if (toolName === "Bash") {
    const cutoff = bashPublishedDecisionLog(input);
    if (cutoff !== null) clearOwnerDecisions(cwd, cutoff);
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
    const values = Array.isArray(raw) ? raw.flatMap(value => splitAnswer(value, item.options)) : splitAnswer(raw, item.options);
    const labels = [...new Set(values.map(value => answerLabel(value, item.options)).filter(Boolean))];
    for (const label of labels) {
      entries.push({
        header: safeText(item.header, HEADER_MAX, REDACTED_HEADER),
        summary: safeText(item.question, SUMMARY_MAX, REDACTED_SUMMARY),
        question_hash: sha256(normalizeSpace(item.question)),
        answer_label: label,
      });
    }
  }
  return entries;
}

// 여러 개를 고른 답이 "A, B" 한 문자열로 오면 선택지 라벨과 맞는지 먼저 보고, 맞지 않으면 ", "로 나눈다.
function splitAnswer(value, options) {
  if (typeof value !== "string") return [value];
  const whole = normalizeSpace(value);
  if (!whole) return [];
  if (matchOption(whole, options)) return [whole];
  return whole.split(/\s*,\s*/).filter(Boolean);
}

function matchOption(value, options) {
  if (!Array.isArray(options)) return null;
  const wanted = normalizeSpace(value).toLowerCase();
  return options.find(candidate => candidate && typeof candidate.label === "string"
    && normalizeSpace(candidate.label).toLowerCase() === wanted) || null;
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
  const option = matchOption(trimmed, options);
  if (!option) return FREE_TEXT_LABEL;
  const label = normalizeSpace(option.label);
  return SECRET_LIKE.test(label) ? FREE_TEXT_LABEL : Array.from(label).slice(0, LABEL_MAX).join("");
}

function safeText(value, max, redacted) {
  const text = normalizeSpace(value);
  if (!text) return "";
  if (SECRET_LIKE.test(text)) return redacted;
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

// git commit 출력의 "[branch abc1234] 제목"에서 새 커밋 SHA를 얻는다. "nothing to commit"처럼 실패한 commit에는 이 줄이 없다.
function verifiedCommitCutoff(cwd, stdout) {
  const printed = /^\[[^\]\n]* ([0-9a-f]{7,40})\]/m.exec(stdout);
  if (!printed) return null;
  const head = git(cwd, ["rev-parse", "HEAD"])?.trim();
  if (!head || !head.startsWith(printed[1])) return null;
  const reflog = git(cwd, ["reflog", "show", "-1", "--date=unix", "HEAD"]);
  if (!reflog || !head.startsWith(reflog.trim().split(" ")[0]) || !/HEAD@\{\d+\}: commit/.test(reflog)) return null;
  const committed = git(cwd, ["log", "-1", "--format=%ct", "HEAD"]);
  if (committed === null) return null;
  const committedMs = Number(committed.trim()) * 1000;
  if (!Number.isFinite(committedMs) || Date.now() - committedMs > COMMIT_RECENT_SECONDS * 1000) return null;
  // 이 명령이 실제로 바꾼 파일만 본다. amend는 HEAD 커밋 전체가 아니라 HEAD@{1}→HEAD 차이로 판정한다.
  // HEAD@{1}이 없거나 git이 실패하면 판정 불가이므로 null(비우지 않음).
  const changed = git(cwd, ["diff", "--name-only", "HEAD@{1}", "HEAD"]);
  return changed !== null && touchesDecisionLog(changed.split("\n")) ? committedMs : null;
}

// git push 인자는 플래그·원격·현재 브랜치 이름만 허용한다. 실패 출력이 있으면 비우지 않는다.
function verifiedPushCutoff(cwd, args, stderr) {
  if (PUSH_FAILURE.test(stderr)) return null;
  const branch = git(cwd, ["rev-parse", "--abbrev-ref", "HEAD"])?.trim();
  if (!branch || branch === "HEAD") return null;
  const positional = args.trim().split(/\s+/).filter(token => token && !token.startsWith("-"));
  // 허용: 원격 이름, 현재 브랜치, HEAD, 같은 이름의 refspec(HEAD:<branch>, <branch>:<branch>). 다른 대상이면 판정하지 않는다.
  const allowedTokens = new Set(["origin", branch, "HEAD", `HEAD:${branch}`, `${branch}:${branch}`]);
  if (!positional.every(token => allowedTokens.has(token))) return null;
  const before = git(cwd, ["rev-parse", "-q", "--verify", "@{u}@{1}"])?.trim();
  const after = git(cwd, ["rev-parse", "-q", "--verify", "@{u}"])?.trim();
  if (!before || !after || before === after) return null;
  const upstream = git(cwd, ["rev-parse", "--symbolic-full-name", "@{u}"])?.trim();
  if (!upstream) return null;
  const reflog = git(cwd, ["reflog", "show", "-1", "--date=unix", upstream]);
  const pushed = reflog && /@\{(\d+)\}: update by push/.exec(reflog);
  if (!pushed) return null;
  const files = git(cwd, ["diff", "--name-only", before, after]);
  return files !== null && touchesDecisionLog(files.split("\n")) ? Number(pushed[1]) * 1000 : null;
}
