// RPL-366: PreToolUse(Bash) 판정 — PR 병합 명령이면 같은 PR·같은 HEAD의 유효 검수 영수증을 요구한다.
//
// 대상 명령(오탐 최소화를 위해 병합 형태만 본다):
//   - gh api -X PUT repos/<o>/<r>/pulls/<n>/merge ... -f sha=<40hex>   (sha 인자가 없으면 차단)
//   - gh pr merge <n> [-R <o/r>] --match-head-commit <40hex>           (SHA 고정 인자가 없으면 차단)
// 그 밖의 gh api 호출(GET 조회 등)과 병합 아닌 명령은 null(개입 없음)을 돌려준다.
//
// 원칙: 이 모듈은 "차단"만 낸다. 영수증이 통과하면 null을 돌려줘 기존 권한 판정(RPL-332 허용 등)에 맡긴다.
// 판정 불가(해석 실패·예외·origin 확인 실패)는 병합으로 간주해 차단한다(fail-closed).
//
// 알려진 한계: gh 밖의 경로(curl PUT, gh api graphql mergePullRequest 등)는 잡지 못한다.
// 영수증 자체도 로컬 파일이라 서명이 없다(review-receipt.mjs 참조). 깜빡 방지 장치다.
import { execFileSync } from "node:child_process";
import { tokenizeShellWords } from "./gh-api-read-allow.mjs";
import { verifyReviewReceipt } from "./review-receipt.mjs";

const SHA_RE = /^[0-9a-f]{40}$/;
const ENDPOINT_RE = /^(?:https?:\/\/[^/]+\/)?\/?repos\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pulls\/([0-9]+)\/merge\/?$/;
const API_VALUE_FLAGS = new Set(["-H", "--header", "-q", "--jq", "-p", "--preview", "--input", "-t", "--template", "--cache", "--hostname"]);
const PR_VALUE_FLAGS = new Set(["-b", "--body", "-F", "--body-file", "-t", "--subject", "-A", "--author-email"]);
const GIT_TIMEOUT_MS = 3000;

// 명령을 단순 연결 단위로 자른다. 따옴표 안의 구분자는 드물어 보수적으로 그대로 자른다(잘못 잘려도 차단 쪽으로 실패).
export function segmentsOf(command) {
  return command.split(/&&|\|\||[;|\n\r]/).map((s) => s.trim()).filter(Boolean);
}

function looksLikeMerge(segment) {
  return /\bgh\b/.test(segment) && (/pulls\/[0-9]+\/merge/.test(segment) || /\bpr\s+merge\b/.test(segment));
}

function parseApiSegment(tokens) {
  let method = null;
  let endpoint = null;
  const fields = [];
  for (let i = 2; i < tokens.length; i++) {
    const t = tokens[i];
    if (t === "-X" || t === "--method") method = tokens[++i] ?? null;
    else if (t.startsWith("--method=")) method = t.slice("--method=".length);
    else if (/^-X./.test(t)) method = t.slice(2);
    else if (t === "-f" || t === "-F" || t === "--field" || t === "--raw-field") fields.push(tokens[++i] ?? "");
    else if (t.startsWith("--field=")) fields.push(t.slice("--field=".length));
    else if (t.startsWith("--raw-field=")) fields.push(t.slice("--raw-field=".length));
    else if (/^-[fF]./.test(t)) fields.push(t.slice(2));
    else if (API_VALUE_FLAGS.has(t)) i++;
    else if (!t.startsWith("-") && endpoint === null) endpoint = t;
  }
  if (!method || method.toUpperCase() !== "PUT") return null; // 병합은 PUT 이다. 다른 메서드는 조회·생성이다.
  const m = ENDPOINT_RE.exec(endpoint ?? "");
  if (!m) return null;
  const shas = fields.filter((f) => f.startsWith("sha=")).map((f) => f.slice("sha=".length));
  return { repo: m[1], pr: Number(m[2]), sha: shas.length === 1 ? shas[0] : null,
    problem: shas.length > 1 ? "sha 인자가 여러 개라 병합 HEAD를 고정할 수 없습니다" : null };
}

function repoFromOrigin(cwd) {
  try {
    const url = execFileSync("git", ["-C", cwd, "remote", "get-url", "origin"], {
      encoding: "utf8", timeout: GIT_TIMEOUT_MS, stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    const m = /github\.com[:/]([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?\/?$/.exec(url);
    return m ? m[1] : null;
  } catch {
    return null;
  }
}

function parsePrMergeSegment(tokens, cwd) {
  let repo = null;
  let sha = null;
  let pr = null;
  let rawTarget = null;
  for (let i = 3; i < tokens.length; i++) {
    const t = tokens[i];
    if (t === "-R" || t === "--repo") repo = tokens[++i] ?? null;
    else if (t.startsWith("--repo=")) repo = t.slice("--repo=".length);
    else if (t === "--match-head-commit") sha = tokens[++i] ?? null;
    else if (t.startsWith("--match-head-commit=")) sha = t.slice("--match-head-commit=".length);
    else if (PR_VALUE_FLAGS.has(t)) i++;
    else if (!t.startsWith("-") && rawTarget === null) rawTarget = t;
  }
  if (rawTarget !== null) {
    const url = /\/pulls\/([0-9]+)/.exec(rawTarget);
    if (url) {
      pr = Number(url[1]);
      repo = repo ?? /github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pull/.exec(rawTarget)?.[1] ?? null;
    } else if (/^[0-9]+$/.test(rawTarget)) pr = Number(rawTarget);
  }
  if (pr === null) {
    return { repo, pr: null, sha, problem: "PR 번호를 확정할 수 없습니다(번호 또는 URL을 명시하세요)" };
  }
  repo = repo ?? repoFromOrigin(cwd);
  if (!repo) return { repo: null, pr, sha, problem: "저장소를 확정할 수 없습니다(-R owner/repo 를 명시하세요)" };
  return { repo, pr, sha, problem: null };
}

// 명령 하나에서 병합 대상 목록을 만든다. 병합이 아니면 빈 배열.
export function mergeTargets(command, cwd) {
  const targets = [];
  for (const segment of segmentsOf(command)) {
    const tokens = tokenizeShellWords(segment);
    if (tokens === null) {
      if (looksLikeMerge(segment)) targets.push({ repo: null, pr: null, sha: null, problem: "명령을 해석하지 못해 병합으로 간주합니다" });
      continue;
    }
    if (tokens[0] === "gh" && tokens[1] === "api") {
      const t = parseApiSegment(tokens);
      if (t) targets.push(t);
    } else if (tokens[0] === "gh" && tokens[1] === "pr" && tokens[2] === "merge") {
      targets.push(parsePrMergeSegment(tokens, cwd));
    }
  }
  return targets;
}

function denyOutput(reason) {
  return {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: `[RPL-366] 병합 차단: ${reason}\n병합 전에 등급에 맞는 독립 검수를 받고 \`node scripts/review-receipt.mjs record ...\`로 영수증을 남기세요.`,
    },
  };
}

// hookInput: 훅 JSON 객체. 차단이면 hookSpecificOutput 객체, 그 밖이면 null.
export function evaluateMergeReceiptGuard(hookInput, env = process.env) {
  if (!hookInput || typeof hookInput !== "object" || hookInput.tool_name !== "Bash") return null;
  const command = hookInput.tool_input?.command;
  if (typeof command !== "string" || !/\bmerge\b/.test(command)) return null;
  const cwd = typeof hookInput.cwd === "string" && hookInput.cwd !== "" ? hookInput.cwd : process.cwd();
  try {
    const targets = mergeTargets(command, cwd);
    for (const t of targets) {
      if (t.problem) return denyOutput(t.problem);
      if (!t.sha) return denyOutput("sha 인자가 없어 병합할 HEAD를 고정할 수 없습니다(SHA 고정 병합 규칙 위반)");
      const v = verifyReviewReceipt({ repo: t.repo, pr: t.pr, sha: t.sha, env });
      if (!v.ok) return denyOutput(`${t.repo}#${t.pr}: ${v.message} [${v.stopped_reason}]`);
    }
    return null;
  } catch {
    // fail-closed: 병합 형태가 보이는데 판정이 실패했으면 차단한다.
    if (/\bgh\b/.test(command) && /pulls\/[0-9]+\/merge|\bpr\s+merge\b/.test(command)) {
      return denyOutput("검수 영수증 판정 중 오류가 나서 병합을 막았습니다");
    }
    return null;
  }
}
