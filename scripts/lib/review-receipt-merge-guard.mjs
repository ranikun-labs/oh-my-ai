// RPL-366: PreToolUse(Bash) 판정 — PR 병합 명령이면 같은 PR·같은 HEAD의 유효 검수 영수증을 요구한다.
//
// 대상 명령:
//   - gh api -X PUT repos/<o>/<r>/pulls/<n>/merge ... -f sha=<40hex>   (sha 인자가 없으면 차단)
//   - gh pr merge <n> [-R <o/r>] --match-head-commit <40hex>           (SHA 고정 인자가 없으면 차단)
// 우회 형태도 같은 기준으로 본다: 환경변수 접두사, env/command/xargs 래퍼, 절대경로 gh,
// bash/sh -c 안의 명령, 줄 이어쓰기, 쿼리 문자열, 따옴표로 쪼갠 단어, 셸 변수 치환.
//
// 원칙: 이 모듈은 "차단"만 낸다. 영수증이 통과하면 null을 돌려줘 기존 권한 판정에 맡긴다.
// 병합 대상을 확정할 수 없으면 차단한다(fail-closed). 병합과 무관한 gh 호출(조회·라벨 PUT 등)은 통과시킨다.
//
// 알려진 한계: 이 훅은 Claude PreToolUse(Bash)에만 연결된다. Codex 경로는 pr-finish를 거칠 때만 확인된다.
// curl PUT 같은 gh 밖의 호출은 잡지 못한다. 영수증 자체도 로컬 파일이라 서명이 없다.
import { execFileSync } from "node:child_process";
import { isValidRepo, verifyReviewReceipt } from "./review-receipt.mjs";

const ENDPOINT_RE = /^(?:https?:\/\/[^/]+\/)?\/?repos\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pulls\/([0-9]+)\/merge$/;
const API_VALUE_FLAGS = new Set(["-H", "--header", "-q", "--jq", "-p", "--preview", "--input", "-t", "--template", "--cache", "--hostname"]);
const PR_VALUE_FLAGS = new Set(["-b", "--body", "-F", "--body-file", "-t", "--subject", "-A", "--author-email"]);
const SHELLS = new Set(["bash", "sh", "zsh", "dash", "ksh"]);
const ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
const GIT_TIMEOUT_MS = 3000;
const MAX_DEPTH = 3;

const unknown = (problem, extra = {}) => ({ repo: null, pr: null, sha: null, problem, ...extra });

// 판정 전 정규화: 줄 이어쓰기 제거, 백슬래시·따옴표 제거(쪼갠 단어 복원), 괄호·백틱·중괄호는 공백으로.
export function normalizeCommand(command) {
  return command
    .replace(/\\\r?\n/g, " ")
    .replace(/[\\"']/g, "")
    .replace(/[()`{}]/g, " ");
}

// 단순 연결 단위로 자른다. 줄바꿈·&&·||·;·|·& 가 경계다.
export function segmentsOf(text) {
  return text.split(/&&|\|\||[;|&\n\r]/).map((s) => s.trim()).filter(Boolean);
}

const basename = (t) => t.slice(t.lastIndexOf("/") + 1);
const hasVar = (t) => t.includes("$");

function parseApi(sub) {
  let method = null;
  let endpoint = null;
  const fields = [];
  for (let i = 2; i < sub.length; i++) {
    const t = sub[i];
    if (t === "-X" || t === "--method") method = sub[++i] ?? "";
    else if (t.startsWith("--method=")) method = t.slice("--method=".length);
    else if (/^-X./.test(t)) method = t.slice(2);
    else if (t === "-f" || t === "-F" || t === "--field" || t === "--raw-field") fields.push(sub[++i] ?? "");
    else if (t.startsWith("--field=")) fields.push(t.slice("--field=".length));
    else if (t.startsWith("--raw-field=")) fields.push(t.slice("--raw-field=".length));
    else if (/^-[fF]./.test(t)) fields.push(t.slice(2));
    else if (API_VALUE_FLAGS.has(t)) i++;
    else if (!t.startsWith("-") && endpoint === null) endpoint = t;
  }
  if (method === null) return [];
  // GET 등 다른 메서드는 조회·생성이다. 메서드가 변수면 PUT일 수 있으므로 확정 불가로 본다.
  if (method.toUpperCase() !== "PUT" && !hasVar(method)) return [];
  const clean = (endpoint ?? "").split(/[?#]/)[0].replace(/\/+$/, "");
  const m = ENDPOINT_RE.exec(clean);
  if (!m || !isValidRepo(m[1])) {
    // 병합 대상으로 보이는데 확정 못 하면 차단한다. 라벨 PUT 같은 무관한 경로는 통과시킨다.
    if (hasVar(method) || clean === "" || /pulls|merge|\$/.test(clean)) {
      return [unknown("PUT 요청의 병합 대상 경로를 확정할 수 없습니다")];
    }
    return [];
  }
  const shas = fields.filter((f) => f.startsWith("sha=")).map((f) => f.slice("sha=".length));
  if (shas.length > 1) {
    return [{ repo: m[1], pr: Number(m[2]), sha: null, problem: "sha 인자가 여러 개라 병합 HEAD를 고정할 수 없습니다" }];
  }
  return [{ repo: m[1], pr: Number(m[2]), sha: shas[0] ?? null, problem: null }];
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

function parsePrMerge(sub, envAssign, cwd) {
  let repo = null;
  let sha = null;
  let rawTarget = null;
  for (let i = 3; i < sub.length; i++) {
    const t = sub[i];
    if (t === "-R" || t === "--repo") repo = sub[++i] ?? null;
    else if (t.startsWith("--repo=")) repo = t.slice("--repo=".length);
    else if (t === "--match-head-commit") sha = sub[++i] ?? null;
    else if (t.startsWith("--match-head-commit=")) sha = t.slice("--match-head-commit=".length);
    else if (PR_VALUE_FLAGS.has(t)) i++;
    else if (!t.startsWith("-") && rawTarget === null) rawTarget = t;
  }
  let pr = null;
  if (rawTarget !== null) {
    const full = /github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pull\/([0-9]+)/.exec(rawTarget);
    const pathOnly = /\/pulls\/([0-9]+)/.exec(rawTarget);
    if (full) {
      pr = Number(full[2]);
      repo = repo ?? full[1];
    } else if (pathOnly) {
      pr = Number(pathOnly[1]);
    } else if (/^[0-9]+$/.test(rawTarget)) {
      pr = Number(rawTarget);
    }
  }
  if (pr === null) return [unknown("PR 번호를 확정할 수 없습니다(번호 또는 URL을 명시하세요)", { sha })];
  repo = repo ?? envAssign.get("GH_REPO") ?? repoFromOrigin(cwd);
  if (!repo || !isValidRepo(repo)) return [unknown("저장소를 확정할 수 없습니다(-R owner/repo 를 명시하세요)", { pr, sha })];
  return [{ repo, pr, sha, problem: null }];
}

// 명령 세그먼트 하나를 판정한다. 병합이 아니면 빈 배열.
function analyzeSegment(segment, cwd, depth) {
  if (depth > MAX_DEPTH) return [unknown("셸 중첩이 너무 깊어 판정할 수 없습니다")];
  const tokens = segment.split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return [];

  // bash/sh -c "<문자열>": 안쪽 문자열을 같은 기준으로 다시 판정한다.
  const shellAt = tokens.findIndex((t) => SHELLS.has(basename(t)));
  if (shellAt >= 0) {
    const cAt = tokens.indexOf("-c", shellAt);
    if (cAt > shellAt) return analyzeText(tokens.slice(cAt + 1).join(" "), cwd, depth + 1);
  }

  const ghAt = tokens.findIndex((t) => basename(t) === "gh");
  if (ghAt < 0) {
    // gh 없이 병합 경로나 pr merge 가 보이면 확정 불가로 차단한다(변수로 gh를 가린 경우).
    const joined = tokens.join(" ");
    if (/pulls\/\S*(merge|\$)/.test(joined) || /\bpr\s+mer/.test(joined)) {
      return [unknown("gh 호출을 확인할 수 없어 병합 여부를 판정할 수 없습니다")];
    }
    return [];
  }
  // 앞쪽 VAR=val 은 환경 설정이다(GH_REPO 등). 래퍼(env, command, xargs, timeout 등)는 건너뛴다.
  const envAssign = new Map();
  for (const t of tokens.slice(0, ghAt)) {
    if (ENV_ASSIGN_RE.test(t)) {
      const eq = t.indexOf("=");
      envAssign.set(t.slice(0, eq), t.slice(eq + 1));
    }
  }
  const sub = tokens.slice(ghAt);
  if (sub[1] === "api") return parseApi(sub);
  if (sub[1] !== undefined && hasVar(sub[1])) {
    return [unknown("gh 하위 명령이 변수라 병합 여부를 판정할 수 없습니다")];
  }
  if (sub[1] === "pr" && sub[2] !== undefined && sub[2].length >= 3 && "merge".startsWith(sub[2])) {
    return parsePrMerge(sub, envAssign, cwd);
  }
  return [];
}

function analyzeText(text, cwd, depth) {
  const out = [];
  for (const segment of segmentsOf(text)) out.push(...analyzeSegment(segment, cwd, depth));
  return out;
}

// 명령 전체에서 병합 대상 목록을 만든다. 병합이 아니면 빈 배열.
export function mergeTargets(command, cwd) {
  return analyzeText(normalizeCommand(command), cwd, 0);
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
  if (typeof command !== "string" || !/gh|pulls|merge|\$/.test(command)) return null;
  const cwd = typeof hookInput.cwd === "string" && hookInput.cwd !== "" ? hookInput.cwd : process.cwd();
  try {
    for (const t of mergeTargets(command, cwd)) {
      if (t.problem) return denyOutput(t.problem);
      if (!t.sha) return denyOutput("sha 인자가 없어 병합할 HEAD를 고정할 수 없습니다(SHA 고정 병합 규칙 위반)");
      const v = verifyReviewReceipt({ repo: t.repo, pr: t.pr, sha: t.sha, env });
      if (!v.ok) return denyOutput(`${t.repo}#${t.pr}: ${v.message} [${v.stopped_reason}]`);
    }
    return null;
  } catch {
    // fail-closed: 병합 형태가 의심되는데 판정이 실패했으면 차단한다.
    if (/gh|pulls|merge/.test(command)) return denyOutput("검수 영수증 판정 중 오류가 나서 병합을 막았습니다");
    return null;
  }
}
