#!/usr/bin/env node
// RPL-541 실패 장부 연결: AI 검수 CI 가 남긴 실패 코멘트 JSON 을 읽어, 요청 결함(failureClass=code)만 반복 실패 장부에 기록한다.
// - 네트워크 호출 없음. gh·API 호출 없음. 입력은 호출자가 미리 받아 둔 코멘트 JSON 파일(절대경로)이다.
// - 신뢰 조건: 작성자 github-actions[bot], 첫 줄이 정확한 마커, 마커 1개, 상태 "- 상태: ERROR", 실패 분류 줄 정확히 1개.
//   하나라도 어긋나면 기록하지 않는다(SKIPPED 또는 UNKNOWN).
// - environment(API 한도·장애·접근 거절)는 기록하지 않고 보고만 한다(REPORT_ONLY).
// - 같은 코멘트 id 는 한 번만 기록한다. 장부의 실패 기록 strategy 에 "자동 검수 코멘트 <id>"를 넣어 중복을 확인한다.
// - 기록에는 고정 값(scope, source=ci, invariant_key, class, head_sha, 코멘트 id)만 들어가고 오류 원문·본문은 들어가지 않는다.
// 장부 저장 위치와 모듈은 바꾸지 않는다(failure-ledger.mjs 의 recordFailure 를 그대로 쓴다).
// 사용: node scripts/auto-review-failure-ingest.mjs --input <코멘트 JSON 절대경로> --scope <RPL-키 또는 task id> [--cwd <worktree 절대경로>]
import { readFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { pathToFileURL } from "node:url";
import { parseFailureLine } from "./auto-review-ci.mjs";
import { FailureLedgerError, LEDGER_FILE, evaluateScopeFailures, recordFailure } from "./lib/failure-ledger.mjs";
import { readUserLocalState, resolveUserLocalStateLocation } from "./lib/user-local-state.mjs";

export const BOT_LOGIN = "github-actions[bot]";
const MARKER_LINE = /^<!-- auto-review-advisory head=([0-9a-f]{40}) -->$/;
const MAX_INPUT_BYTES = 2_000_000;

const rtrim = (s) => s.replace(/\r$/, "");
// failure-ledger 의 scope 정규화와 같은 규칙: 앞뒤 공백을 자르고, Jira 키는 대문자 그대로, 그 밖은 소문자.
// 장부 모듈의 normalizeScope 는 export 되어 있지 않아 같은 규칙을 여기 둔다(장부 모듈은 바꾸지 않는다). 규칙이 바뀌면 같이 바꾼다.
const normalizeScope = (s) => {
  const text = typeof s === "string" ? s.trim() : "";
  return /^[A-Z][A-Z0-9]+-[0-9]+$/.test(text) ? text : text.toLowerCase();
};

// 같은 코멘트가 이미 기록됐는지 장부 파일을 읽어 확인한다(쓰기 없음).
function alreadyRecorded({ cwd, scope, invariantKey, strategy, options }) {
  const location = resolveUserLocalStateLocation(cwd, LEDGER_FILE, options);
  const text = readUserLocalState(location);
  if (text === null) return false;
  const parsed = JSON.parse(text);
  return parsed.events.some((e) => e.kind === "failure" && e.scope === scope && e.invariant_key === invariantKey && e.strategy === strategy);
}

// 한 코멘트를 판정한다. 본문·오류 원문은 결과에 싣지 않는다.
export function ingestOne({ comment, scope: rawScope, cwd, options = {} }) {
  const scope = normalizeScope(rawScope);
  const id = comment?.id;
  if (!Number.isSafeInteger(id) || id <= 0) return { comment_id: null, decision: "UNKNOWN", reason: "코멘트 id 없음" };
  const out = (extra) => ({ comment_id: id, ...extra });
  if (comment?.user?.login !== BOT_LOGIN) return out({ decision: "SKIPPED", reason: "봇 코멘트가 아님" });
  const body = typeof comment.body === "string" ? comment.body : "";
  const lines = body.split("\n").map(rtrim);
  const marker = MARKER_LINE.exec(lines[0] ?? "");
  if (!marker) return out({ decision: "SKIPPED", reason: "검수 마커가 첫 줄에 없음" });
  if (body.split("<!-- auto-review-advisory").length - 1 !== 1) return out({ decision: "UNKNOWN", reason: "마커가 여러 개라 모호함" });
  const status = lines.find((l) => l.startsWith("- 상태: "));
  if (!status || !/^- 상태: ERROR( \(|$)/.test(status)) return out({ decision: "SKIPPED", reason: "실패(ERROR) 결과가 아님" });
  const classLines = lines.filter((l) => l.startsWith("- 실패 분류: "));
  if (classLines.length !== 1) return out({ decision: "UNKNOWN", reason: "실패 분류 줄이 없거나 여러 개" });
  const failure = parseFailureLine(classLines[0]);
  if (!failure) return out({ decision: "UNKNOWN", reason: "실패 분류 줄 형식 오류" });
  if (failure.failureClass !== "code") {
    return out({ decision: "REPORT_ONLY", failure_class: failure.failureClass, kind: failure.kind, invariant_key: failure.invariantKey, reason: "환경·사용량 문제는 장부에 기록하지 않음" });
  }
  const strategy = `자동 검수 코멘트 ${id}`;
  try {
    if (alreadyRecorded({ cwd, scope, invariantKey: failure.invariantKey, strategy, options })) {
      return out({ decision: "DUPLICATE", failure_class: "code", kind: failure.kind, invariant_key: failure.invariantKey, reason: "같은 코멘트가 이미 기록됨(횟수 증가 없음)" });
    }
    const r = recordFailure(cwd, { scope, source: "ci", invariantKey: failure.invariantKey, strategy, class: "code", headSha: marker[1] }, options);
    return out({ decision: "RECORDED", failure_class: "code", kind: failure.kind, invariant_key: failure.invariantKey, ledger_status: r.status, occurrences: r.occurrences, reason: "요청 결함 실패를 장부에 기록" });
  } catch (error) {
    // 오류 메시지 원문은 싣지 않고 장부 오류 코드만 싣는다.
    const code = error instanceof FailureLedgerError ? error.code : "unknown";
    return out({ decision: "ERROR", reason: `장부 기록 실패(${code})` });
  }
}

export function ingestComments({ comments, scope, cwd, options = {} }) {
  return comments.map((comment) => ingestOne({ comment, scope, cwd, options }));
}

function parseArgs(argv) {
  const allowed = new Set(["--input", "--scope", "--cwd"]);
  const o = {};
  for (let i = 0; i < argv.length; i += 2) {
    if (!allowed.has(argv[i]) || argv[i + 1] === undefined) throw new Error("사용법: --input <절대경로> --scope <scope> [--cwd <절대경로>]");
    o[argv[i].slice(2)] = argv[i + 1];
  }
  if (!o.input || !isAbsolute(o.input) || !o.scope) throw new Error("사용법: --input <절대경로> --scope <scope> [--cwd <절대경로>]");
  return o;
}

export function main(argv, env = process.env) {
  let args;
  try {
    args = parseArgs(argv.slice(2));
  } catch (e) {
    console.error(e.message);
    return 2;
  }
  const cwd = args.cwd ?? process.cwd();
  if (!isAbsolute(cwd)) {
    console.error("--cwd 는 절대경로여야 한다");
    return 2;
  }
  let raw;
  try {
    raw = readFileSync(args.input, "utf8");
  } catch {
    console.error("입력 파일 읽기 실패");
    return 2;
  }
  if (Buffer.byteLength(raw, "utf8") > MAX_INPUT_BYTES) {
    console.error("입력이 너무 크다");
    return 2;
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    console.error("입력 JSON 파싱 실패");
    return 2;
  }
  const comments = Array.isArray(parsed) ? parsed : [parsed];
  const options = { env, stateRootOverride: undefined };
  const scope = normalizeScope(args.scope);
  try {
    // scope 형식을 장부 규칙으로 검증한다(잘못이면 scope_invalid 로 던진다). 읽기만 한다.
    evaluateScopeFailures(cwd, { scope: args.scope }, options);
  } catch (error) {
    console.error(`scope 거부(${error instanceof FailureLedgerError ? error.code : "unknown"})`);
    return 2;
  }
  const results = ingestComments({ comments, scope, cwd, options });
  console.log(JSON.stringify({ scope, results }, null, 2));
  return results.some((r) => r.decision === "ERROR") ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main(process.argv, process.env);
}
