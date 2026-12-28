// RPL-366 / RPL-401: PreToolUse(Bash) 판정 — PR 병합 명령이면 병합 경계(통합 브랜치·rebase·SHA 고정·Owner 확인 경로·
// 검수 모드 required 의 같은 HEAD 검수 결과)를 확인한다. 검수 영수증(증명) 판정은 RPL-401 에서 제거했다.
//
// 판정 방식은 허용 목록(allowlist)이다. 형태별 차단 목록은 우회가 반복돼 쓰지 않는다.
//  (a) 통과: 리터럴 명령 위치의 병합과 무관한 호출. gh pr view/list/create/checks/diff/status/comment, gh run,
//      gh issue, gh search, gh status, gh repo view, gh auth status, PUT 이 아니거나 pulls/merge 가 아닌 gh api,
//      그 밖의 리터럴 비-gh 명령. 따옴표 안의 글자는 명령으로 보지 않는다.
//  (b) 영수증 검증으로 가는 병합 형태만: `gh api -X PUT repos/<o>/<r>/pulls/<n>/merge ... -f sha=<40hex>`(--input 없음)
//      또는 `gh pr merge <n> ... --match-head-commit <40hex>`. 저장소는 -R, GH_REPO, git origin 순으로 해석한다.
//  (c) 그 밖에 gh를 실행할 수 있는 구간은 모두 차단한다(알 수 없는 하위 명령, 변수·치환, 하위 명령 앞 플래그,
//      alias·extension, xargs·parallel 뒤 gh 등). 명령 위치가 변수·치환인 구간은 병합 신호(merge·pulls·pr·gh·api 등)가
//      있을 때만 차단한다(일반 `$CC build` 같은 오탐 방지).
//
// 원칙: 판정 불가는 차단(fail-closed). 이 모듈은 차단 또는 null(기존 판정에 맡김)만 돌려준다.
// 알려진 한계: Claude PreToolUse(Bash)에만 연결된다(Codex는 pr-finish 경로만). node·python 등 다른 인터프리터 안에서
// 실행되는 gh는 보지 않는다.
import { execFileSync } from "node:child_process";
import { appendOwnerConfirmAudit } from "./merge-boundary-owner-confirm-audit.mjs";
import { GUARD_RECOVERY_HINT, MERGE_SIGNAL_RE, guardRelevant } from "./guard-failure-deny.mjs";
import { OWNER_CONFIRM_CODE, DEFAULT_POLICY_PATH, SYNC_MERGE_METHOD, budgetTimeout, checksProblem, classifyMergeBase, epicSyncProblem, harnessSnapshot, isValidRepo, listCheckRuns, loadBranchPolicy, loadDeltaPolicy, optionalCheckEntries, optionalCheckVerdict, policyLandedAtMs, ownerConfirmEpics, prefetchMergeFacts, pureSyncVerdict, requiredReviewProblem, verifyMergeBoundary } from "./merge-boundary.mjs";

const SHELLS = new Set(["bash", "sh", "zsh", "dash", "ksh"]);
// 래퍼별로 값을 받는 옵션만 나눈다(sudo -n 은 값이 없다. 전역 집합으로 두면 gh 가 건너뛰어진다).
const WRAPPER_VALUE_OPTS = {
  env: new Set(["-u", "-C", "-S"]),
  timeout: new Set(["-s", "-k"]),
  nice: new Set(["-n"]),
  stdbuf: new Set(["-i", "-o", "-e"]),
  sudo: new Set(["-u", "-g", "-C", "-p", "-h", "-U", "-r", "-t", "-T"]),
  watch: new Set(["-n"]),
  xargs: new Set(["-n", "-P", "-I", "-L", "-d", "-s", "-E", "-a"]),
  parallel: new Set(["-j", "-n", "-S"]),
};
const WRAPPERS = new Set(["env", "command", "exec", "nohup", "time", "sudo", "nice", "stdbuf", "timeout", "builtin", "xargs", "parallel", "watch", "coproc"]);
// 셸 예약어는 명령이 아니므로 건너뛴다. 그 뒤의 단어가 실제 명령 위치다.
const SHELL_RESERVED = new Set(["then", "do", "else", "elif", "if", "while", "until", "!", "{", "}", "for", "select", "coproc"]);
const ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
// 신호 글자 목록은 가드 예외 판정(guard-failure-deny.mjs)과 함께 쓴다(RPL-364: 바깥·안쪽 판정 기준을 같게 둔다).
const SIGNAL_RE = MERGE_SIGNAL_RE;
const GH_TOP_PASS = new Set(["run", "issue", "search", "status"]);
const GH_PR_PASS = new Set(["view", "list", "create", "checks", "diff", "status", "comment"]);
const API_VALUE_FLAGS = new Set(["-H", "--header", "-q", "--jq", "-p", "--preview", "-t", "--template", "--cache", "--hostname"]);
const PR_VALUE_FLAGS = new Set(["-b", "--body", "-F", "--body-file", "-t", "--subject", "-A", "--author-email"]);
const MERGE_BOOL_SKIP = new Set(["--rebase", "--squash", "--merge", "--auto", "--delete-branch", "--admin", "-d", "-m", "-r", "-s"]);
const MAX_DEPTH = 4;
const GIT_TIMEOUT_MS = 3000;
const GH_WORD_RE = /^(?:.*\/)?gh$/;
const GH_ANY_RE = /(?:^|[^A-Za-z0-9_-])gh(?![A-Za-z0-9_-])/;
const MERGE_TEXT_RE = /merge|pulls\//;
const GLOB_RE = /[*?[]/;
const REDIR_RE = /^\d*[<>]/;
const REDIR_BARE_RE = /^\d*[<>]+&?$/;

const basename = (v) => v.slice(v.lastIndexOf("/") + 1);
const isSha = (v) => typeof v === "string" && /^[0-9a-f]{40}$/.test(v);
const block = (problem, extra = {}) => [{ repo: null, pr: null, sha: null, problem, ...extra }];

// 따옴표·백슬래시 규칙을 지키며 토큰화한다. 구분자(; & | 개행 괄호, 단독 중괄호)에서 구간을 나눈다.
// 토큰: { v, dyn, q, udyn }. dyn 은 작은따옴표 밖의 $ 또는 백틱 포함 여부, q 는 따옴표가 섞인 토큰 여부다.
// udyn 은 따옴표 없이(비인용) 나온 $ 또는 백틱이 있는지다. 비인용 변수는 단어 분리·글롭으로 여러 인자가 될 수 있다.
export function tokenize(text) {
  const segments = [];
  let seg = [];
  let cur = null;
  let state = "none"; // none | single | double
  const add = (ch, dyn, unq = false) => {
    cur = { v: (cur?.v ?? "") + ch, dyn: (cur?.dyn ?? false) || dyn, q: cur?.q ?? false, udyn: (cur?.udyn ?? false) || (dyn && unq) };
  };
  const markQuoted = () => { cur = cur ?? { v: "", dyn: false, q: false }; cur.q = true; };
  const endTok = () => { if (cur !== null) { seg.push(cur); cur = null; } };
  const endSeg = () => { endTok(); if (seg.length) segments.push(seg); seg = []; };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (state === "single") {
      if (ch === "'") state = "none";
      else add(ch, false);
      continue;
    }
    if (state === "double") {
      if (ch === '"') { state = "none"; continue; }
      if (ch === "\\" && i + 1 < text.length) { i++; add(text[i], false); continue; }
      add(ch, ch === "$" || ch === "`");
      continue;
    }
    if (ch === "\\" && text[i + 1] === "\n") { i++; continue; }
    if (ch === "\\" && i + 1 < text.length) { i++; add(text[i], false); continue; }
    if (ch === "'") { state = "single"; markQuoted(); continue; }
    if (ch === '"') { state = "double"; markQuoted(); continue; }
    if (ch === " " || ch === "\t") { endTok(); continue; }
    if (ch === "\n" || ch === "\r" || ch === ";" || ch === "&" || ch === "|" || ch === "(" || ch === ")") { endSeg(); continue; }
    // 단독 중괄호({ ... })는 명령 묶음이다. {owner}처럼 단어 일부인 중괄호는 리터럴이다.
    if ((ch === "{" || ch === "}") && cur === null && (i + 1 >= text.length || /[\s;]/.test(text[i + 1]))) { endSeg(); continue; }
    add(ch, ch === "$" || ch === "`", true);
  }
  endSeg();
  return segments;
}

// $(...) 와 `...` 치환을 떼어 재귀 판정 대상으로 돌려주고, 원문에는 $SUB 자리표시자를 남긴다.
function extractSubstitutions(text) {
  const inner = [];
  let out = "";
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "$" && text[i + 1] === "(") {
      let depth = 0;
      let j = i + 1;
      for (; j < text.length; j++) {
        if (text[j] === "(") depth++;
        else if (text[j] === ")") { depth--; if (depth === 0) break; }
      }
      inner.push(text.slice(i + 2, j));
      out += "$SUB";
      i = j;
      continue;
    }
    if (text[i] === "`") {
      const j = text.indexOf("`", i + 1);
      if (j > i) {
        inner.push(text.slice(i + 1, j));
        out += "$SUB";
        i = j;
        continue;
      }
    }
    out += text[i];
  }
  return { text: out, inner };
}

function repoFromOrigin(cwd) {
  try {
    const url = execFileSync("git", ["-C", cwd, "remote", "get-url", "origin"], {
      encoding: "utf8", killSignal: "SIGKILL", timeout: budgetTimeout(GIT_TIMEOUT_MS), stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    const m = /github\.com[:/]([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?\/?$/.exec(url);
    return m ? m[1] : null;
  } catch {
    return null;
  }
}

// 저장소 해석: 명시 -R, 명령 앞 GH_REPO, 프로세스 GH_REPO, git origin 순. 실패하면 null.
function resolveRepo(explicit, ctx) {
  const r = explicit ?? ctx.env.GH_REPO ?? ctx.processEnv.GH_REPO ?? repoFromOrigin(ctx.cwd);
  return r && isValidRepo(r) ? r : null;
}

// RPL-457: 변수·치환이 섞인 gh api 가 "확실한 읽기"인지 판정한다. allowlist 이며, 애매하면 false(차단)다.
// 통과 조건(모두 만족):
//  - 메서드가 리터럴 GET(대소문자 무관)이거나, 메서드 플래그와 본문 플래그(-f/-F/--field/--raw-field)가 모두 없다.
//    (gh 는 본문이 있으면 기본 메서드를 POST 로 바꾸므로, 메서드 없이 본문만 있는 호출은 쓰기다.)
//  - 엔드포인트가 graphql 이 아니다. 변수 엔드포인트는 repos/ 로 시작하고 .. · % · \ · 치환이 없어야 한다.
//  - 메서드 변경 헤더(X-HTTP-Method-Override 등)가 없다. --input 은 본문을 외부에서 읽으므로 판정 밖이다.
//  - 변수는 큰따옴표 안의 값으로만 나온다(경로·본문 필드 값). 비인용 변수, 플래그·메서드·헤더 위치 변수, $(...)·백틱은 차단한다.
// RPL-457 R1: gh(pflag)는 짧은 플래그를 묶어 읽는다(-iXPUT = -i -X PUT, -ifbody=x = -i -f body=x).
// 두 번째 글자가 값을 받는 짧은 플래그(X f F H p q t R)가 아니면서 길이 3 이상인 단일 대시 토큰은 묶음이다.
// 묶음 안의 메서드·본문 플래그를 정확히 풀 수 없으므로 판정 불가로 보고 차단한다(fail-closed).
const isBundledShort = (t) => /^-[^-]/.test(t) && t.length >= 3 && !/^-[XfFHpqtR]/.test(t);
const READONLY_HEADER_RE = /method|override/i;
// RPL-530: 변수 앞의 리터럴 부분은 repos/<o>/<r>/... 형태면 허용한다(예: repos/o/r/pulls/$n). 쿼리·조각 문자는 뺀다.
// 변수 값은 GET 만 허용되므로 쓰기 경로가 되지 않는다. 쓰기 판정은 메서드·본문 검사가 맡는다.
const VAR_ENDPOINT_PREFIX_RE = /^(?:https?:\/\/[^/]+\/)?\/?repos\/[^?#]*$/;
const varInDoubleQuotesOnly = (tok) => tok.dyn && !tok.udyn && !tok.v.includes("$SUB") && !tok.v.includes("`");
function isProvenReadOnlyApi(args) {
  let method = null;
  let methodCount = 0;
  let endpoint = null;
  let hasBody = false;
  for (let i = 0; i < args.length; i++) {
    const tok = args[i];
    const t = tok.v;
    if (tok.dyn && t.startsWith("-")) return false; // 플래그 자체가 변수면 무엇을 켜는지 알 수 없다.
    if (isBundledShort(t)) return false; // 묶음 플래그(-iXPUT 등)는 안의 메서드·본문을 풀 수 없다.
    if (t === "-X" || t === "--method") {
      const m = args[++i];
      if (!m || m.dyn) return false;
      method = m.v;
      methodCount++;
      continue;
    }
    if (/^-X=?.+$/.test(t)) { method = t.replace(/^-X=?/, ""); methodCount++; continue; }
    if (t.startsWith("--method=")) { method = t.slice("--method=".length); methodCount++; continue; }
    if (t === "-f" || t === "-F" || t === "--field" || t === "--raw-field") {
      const v = args[++i];
      if (!v || (v.dyn && !varInDoubleQuotesOnly(v))) return false;
      hasBody = true;
      continue;
    }
    if (/^--(field|raw-field)=/.test(t) || /^-[fF]./.test(t)) { hasBody = true; continue; }
    if (t === "--input" || t.startsWith("--input=")) return false;
    if (t === "-H" || t === "--header") {
      const h = args[++i];
      if (!h || h.dyn || READONLY_HEADER_RE.test(h.v)) return false;
      continue;
    }
    if (t.startsWith("--header=") || /^-H./.test(t)) {
      const h = t.startsWith("--header=") ? t.slice("--header=".length) : t.slice(2);
      if (READONLY_HEADER_RE.test(h)) return false;
      continue;
    }
    if ((API_VALUE_FLAGS.has(t) || t === "-R" || t === "--repo")) {
      const v = args[++i];
      if (!v || v.dyn) return false;
      continue;
    }
    if (!t.startsWith("-")) {
      if (endpoint !== null) return false; // 경로가 둘 이상이면 어느 것이 대상인지 확정할 수 없다.
      endpoint = tok;
    }
  }
  if (methodCount > 1) return false;
  if (method !== null && method.toUpperCase() !== "GET") return false;
  if (method === null && hasBody) return false; // 메서드 없이 본문이 있으면 gh 가 POST 로 바꾼다.
  if (endpoint === null) return false;
  if (/graphql/i.test(endpoint.v)) return false;
  if (endpoint.dyn) {
    if (!varInDoubleQuotesOnly(endpoint)) return false;
    const k = endpoint.v.search(/[$`]/);
    if (!VAR_ENDPOINT_PREFIX_RE.test(endpoint.v.slice(0, k))) return false;
    if (/\.\.|%|\\/.test(endpoint.v)) return false;
    if (/merge/i.test(endpoint.v)) return false; // RPL-530: 병합 엔드포인트 변수 호출은 읽기로도 확정하지 않는다(fail-closed).
  }
  return true;
}

// gh api 판정. args 는 "api" 다음 토큰들.
function analyzeApi(args, ctx) {
  let method = null;
  let methodCount = 0;
  let endpoint = null;
  let hasInput = false;
  let explicitRepo = null;
  const fields = [];
  for (let i = 0; i < args.length; i++) {
    const t = args[i].v;
    // RPL-457 R1: 묶음 플래그(-iXPUT 등)는 안에 숨은 메서드·본문을 풀 수 없으므로 판정 불가로 차단한다.
    if (isBundledShort(t)) return block("짧은 플래그 묶음(예: -iXPUT)은 메서드를 확정할 수 없어 차단합니다");
    const mX = /^-X=?(.+)$/.exec(t);
    if (t === "-X" || t === "--method") { method = args[++i]?.v ?? ""; methodCount++; continue; }
    if (mX) { method = mX[1]; methodCount++; continue; }
    if (t.startsWith("--method=")) { method = t.slice("--method=".length); methodCount++; continue; }
    if (t === "-f" || t === "-F" || t === "--field" || t === "--raw-field") { fields.push(args[++i]?.v ?? ""); continue; }
    if (t.startsWith("--field=")) { fields.push(t.slice("--field=".length)); continue; }
    if (t.startsWith("--raw-field=")) { fields.push(t.slice("--raw-field=".length)); continue; }
    const mf = /^-[fF](.+)$/.exec(t);
    if (mf) { fields.push(mf[1]); continue; }
    if (t === "--input") { hasInput = true; i++; continue; }
    if (t.startsWith("--input=")) { hasInput = true; continue; }
    if (t === "-R" || t === "--repo") { explicitRepo = args[++i]?.v ?? null; continue; }
    if (t.startsWith("--repo=")) { explicitRepo = t.slice("--repo=".length); continue; }
    // RPL-457 R1: -Rowner/repo 처럼 붙은 형태도 대상 저장소로 읽는다(무시하면 다른 repo 의 병합을 놓친다).
    if (/^-R./.test(t)) { explicitRepo = t.slice(2).replace(/^=/, ""); continue; }
    if (API_VALUE_FLAGS.has(t)) { i++; continue; }
    if (!t.startsWith("-") && endpoint === null) endpoint = t;
  }
  if (methodCount > 1) return block("gh api 메서드 지정이 여러 번이라 병합 여부를 확정할 수 없습니다");
  if (method === null || method.toUpperCase() !== "PUT") return []; // PUT 이 아닌 호출은 병합이 아니다.
  if (endpoint === null) return block("PUT 요청의 대상 경로가 없어 병합 여부를 확정할 수 없습니다");
  if (/[*?[%]/.test(endpoint)) return block("PUT 요청 경로에 글롭·인코딩이 있어 병합 여부를 확정할 수 없습니다");
  const clean = endpoint.replace(/^https?:\/\/[^/]+\//, "").replace(/^\/+/, "").split(/[?#]/)[0].replace(/\/+$/, "");
  if (!/pulls|merge/.test(clean)) return []; // 병합과 무관한 PUT(라벨 등)은 통과시킨다.
  const pm = /^repos\/([^/]+)\/([^/]+)\/pulls\/([0-9]+)\/merge$/.exec(clean);
  if (!pm) return block("PUT 요청 경로가 병합 형식(repos/<o>/<r>/pulls/<n>/merge)이 아니라 확정할 수 없습니다");
  if (hasInput) return block("--input 으로 본문을 주는 병합은 SHA 고정을 확인할 수 없어 차단합니다");
  // {owner}/{repo} 자리표시자는 -R, GH_REPO, origin 으로 채운다. 리터럴 부분은 그대로 쓴다(GitHub가 쓰는 값과 같다).
  let owner = pm[1];
  let name = pm[2];
  if (owner === "{owner}" || name === "{repo}") {
    const resolved = resolveRepo(explicitRepo, ctx);
    if (!resolved) return block("저장소를 확정할 수 없습니다(GH_REPO 또는 -R 로 명시하세요)");
    const [ro, rn] = resolved.split("/");
    if (owner === "{owner}") owner = ro;
    if (name === "{repo}") name = rn;
  }
  const repo = `${owner}/${name}`;
  if (!isValidRepo(repo)) return block("저장소 이름이 올바르지 않아 병합 대상을 확정할 수 없습니다");
  const shas = fields.filter((f) => f.startsWith("sha=")).map((f) => f.slice(4));
  if (shas.length > 1) return [{ repo, pr: Number(pm[3]), sha: null, mergeMethod: null, problem: "sha 인자가 여러 개라 병합 HEAD를 고정할 수 없습니다" }];
  // RPL-495 후속: merge_method 는 마지막이 아니라 하나만 허용한다. 없으면 null(GitHub 기본 merge commit 으로 간주해 거부한다).
  const methods = fields.filter((f) => f.startsWith("merge_method=")).map((f) => f.slice("merge_method=".length));
  const mergeMethod = methods.length === 1 ? methods[0] : null;
  return [{ repo, pr: Number(pm[3]), sha: shas[0] ?? null, mergeMethod, problem: null }];
}

// gh pr merge 판정. args 는 "merge" 다음 토큰들.
function analyzePrMerge(args, ctx) {
  let explicitRepo = null;
  let sha = null;
  let target = null;
  // RPL-495 후속: 병합 방식 플래그. 하나가 아니면 null 이다(gh pr merge 는 push 가드가 먼저 막는다. 여기서는 확인용).
  const methodFlags = new Set();
  for (let i = 0; i < args.length; i++) {
    const t = args[i].v;
    if (t === "-R" || t === "--repo") { explicitRepo = args[++i]?.v ?? null; continue; }
    if (t.startsWith("--repo=")) { explicitRepo = t.slice("--repo=".length); continue; }
    if (t === "--match-head-commit") { sha = args[++i]?.v ?? null; continue; }
    if (t.startsWith("--match-head-commit=")) { sha = t.slice("--match-head-commit=".length); continue; }
    if (t === "--rebase" || t === "-r") { methodFlags.add("rebase"); continue; }
    if (t === "--squash" || t === "-s") { methodFlags.add("squash"); continue; }
    if (t === "--merge" || t === "-m") { methodFlags.add("merge"); continue; }
    if (PR_VALUE_FLAGS.has(t)) { i++; continue; }
    if (MERGE_BOOL_SKIP.has(t) || t.startsWith("-")) continue;
    if (target === null) target = t;
  }
  let pr = null;
  let urlRepo = null;
  if (target !== null) {
    const full = /github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pull\/([0-9]+)/.exec(target);
    if (full) { urlRepo = full[1]; pr = Number(full[2]); }
    else if (/^[0-9]+$/.test(target)) pr = Number(target);
  }
  if (pr === null) return block("PR 번호를 확정할 수 없습니다(번호 또는 URL을 명시하세요)", { sha });
  const repo = resolveRepo(explicitRepo ?? urlRepo, ctx);
  if (!repo) return block("저장소를 확정할 수 없습니다(-R owner/repo 또는 GH_REPO 를 명시하세요)", { pr, sha });
  return [{ repo, pr, sha, mergeMethod: methodFlags.size === 1 ? [...methodFlags][0] : null, problem: null }];
}

// gh 호출 하나의 판정. args 는 "gh" 다음 토큰들.
function analyzeGh(args, ctx) {
  if (args.length === 0) return [];
  const a0 = args[0];
  // RPL-530: 도움말·버전 출력만 하는 단독 호출은 병합과 무관하다(인자가 더 붙으면 기존 판정으로 간다).
  if (args.length === 1 && !a0.dyn && (a0.v === "--version" || a0.v === "--help")) return [];
  if (a0.dyn) return block("gh 하위 명령이 변수·치환이라 병합 여부를 판정할 수 없습니다");
  const sub = a0.v;
  if (sub.startsWith("-")) return block(`gh 앞쪽 플래그(${sub})는 허용하지 않습니다`);
  if (sub === "api") {
    // RPL-457: 변수가 있어도 확실한 읽기 GET 이면 통과시킨다. 그 밖의 변수 호출은 기존처럼 차단한다.
    if (args.slice(1).some((a) => a.dyn) && !isProvenReadOnlyApi(args.slice(1))) return block("gh api 인자에 변수·치환이 있어 판정할 수 없습니다");
    return analyzeApi(args.slice(1), ctx);
  }
  if (sub === "pr") {
    const a1 = args[1];
    if (!a1) return [];
    if (a1.dyn) return block("gh pr 하위 명령이 변수·치환이라 병합 여부를 판정할 수 없습니다");
    if (a1.v.startsWith("-")) return block(`gh pr 하위 명령 앞 플래그(${a1.v})는 허용하지 않습니다`);
    if (a1.v === "merge") {
      if (args.slice(2).some((a) => a.dyn)) return block("gh pr merge 인자에 변수·치환이 있어 판정할 수 없습니다");
      return analyzePrMerge(args.slice(2), ctx);
    }
    if (GH_PR_PASS.has(a1.v)) return [];
    return block(`gh pr ${a1.v} 는 허용 목록에 없어 차단합니다(병합 가능성 확인 불가)`);
  }
  if (sub === "alias" || sub === "extension") return block(`gh ${sub} 는 명령 우회에 쓰일 수 있어 차단합니다`);
  if (GH_TOP_PASS.has(sub)) return [];
  if (sub === "repo" && args[1]?.v === "view") return [];
  if (sub === "auth" && args[1]?.v === "status") return [];
  return block(`gh ${sub} 는 허용 목록에 없어 차단합니다`);
}

// 명령 시작 위치들: 앞쪽 VAR=val, 리다이렉션, 래퍼(옵션·값 포함)를 건너뛴 첫 명령, xargs·parallel·find -exec 뒤의 명령.
function commandStarts(tokens) {
  const starts = new Set();
  let i = 0;
  while (i < tokens.length) {
    const { v, dyn } = tokens[i];
    if (!dyn && ENV_ASSIGN_RE.test(v)) { i++; continue; }
    if (!dyn && REDIR_RE.test(v)) { i += REDIR_BARE_RE.test(v) ? 2 : 1; continue; }
    if (!dyn && SHELL_RESERVED.has(v)) { i++; continue; }
    if (!dyn && WRAPPERS.has(basename(v))) {
      const valueOpts = WRAPPER_VALUE_OPTS[basename(v)] ?? new Set();
      i++;
      while (i < tokens.length && (tokens[i].v.startsWith("-") || /^[0-9.]+[smhd]?$/.test(tokens[i].v))) {
        const opt = tokens[i].v;
        i += valueOpts.has(opt) ? 2 : 1;
      }
      continue;
    }
    break;
  }
  if (i < tokens.length) starts.add(i);
  for (let j = 0; j < tokens.length; j++) {
    const v = tokens[j].v;
    if (basename(v) === "xargs" || basename(v) === "parallel" || v === "-exec" || v === "-execdir" || v === "-ok") {
      let k = j + 1;
      while (k < tokens.length && (tokens[k].v.startsWith("-") || /^[0-9]+$/.test(tokens[k].v) || tokens[k].v === "{}")) k++;
      if (k < tokens.length) starts.add(k);
    }
  }
  return [...starts];
}

function analyzeCommandAt(tokens, start, ctx) {
  const cmd = tokens[start];
  const args = tokens.slice(start + 1);
  if (cmd.dyn || GLOB_RE.test(cmd.v)) {
    // 명령 위치가 변수·치환·글롭이면 실제 명령을 알 수 없다. 병합 신호가 구간에 있을 때만 차단한다.
    return SIGNAL_RE.test(ctx.segmentText) ? block("명령 위치가 변수·치환·글롭이라 gh 여부를 확인할 수 없습니다") : [];
  }
  const base = basename(cmd.v);
  if (base === "eval") {
    if (args.some((a) => a.dyn)) return block("eval 인자에 변수·치환이 있어 판정할 수 없습니다");
    return analyzeText(args.map((a) => a.v).join(" "), ctx.cwd, ctx.env, ctx.processEnv, ctx.depth + 1, ctx.stats);
  }
  if (SHELLS.has(base)) {
    const cAt = args.findIndex((a) => a.v === "-c");
    if (cAt >= 0) {
      const rest = args.slice(cAt + 1);
      if (rest.some((a) => a.dyn)) return block("셸 -c 인자에 변수·치환이 있어 판정할 수 없습니다");
      if (rest.length === 0) return [];
      return analyzeText(rest.map((a) => a.v).join(" "), ctx.cwd, ctx.env, ctx.processEnv, ctx.depth + 1, ctx.stats);
    }
    // -c 없이 셸을 띄우면 표준 입력의 명령을 실행할 수 있다. 원문에 gh 나 병합 신호가 있으면 차단한다.
    return GH_ANY_RE.test(ctx.stats.raw) || MERGE_TEXT_RE.test(ctx.stats.raw) ? block("셸로 넘어가는 명령을 확인할 수 없어 차단합니다") : [];
  }
  if (base === "gh") {
    ctx.stats.analyzedGh++;
    // xargs·parallel·find -exec 뒤의 gh 는 인자가 어디서 오는지 알 수 없으므로 허용하지 않는다.
    const viaWrapper = tokens.slice(0, start).some((t) => ["xargs", "parallel", "-exec", "-execdir", "-ok"].includes(basename(t.v)) || ["-exec", "-execdir", "-ok"].includes(t.v));
    if (viaWrapper) return block("xargs·parallel·find -exec 뒤의 gh는 허용하지 않습니다");
    return analyzeGh(args, ctx);
  }
  return [];
}

function analyzeText(text, cwd, env, processEnv, depth, stats) {
  if (depth > MAX_DEPTH) return block("명령 중첩이 너무 깊어 판정할 수 없습니다");
  const sub = extractSubstitutions(text);
  const out = [];
  for (const innerText of sub.inner) out.push(...analyzeText(innerText, cwd, env, processEnv, depth + 1, stats));
  for (const tokens of tokenize(sub.text)) {
    // 따옴표 밖에 나온 gh 단어 수. analyzeGh 까지 도달한 수와 비교해 판정 밖의 gh 호출을 찾는다.
    stats.unquotedGh += tokens.filter((t) => !t.q && GH_WORD_RE.test(t.v)).length;
    const segmentText = tokens.map((t) => t.v).join(" ");
    const segEnv = {};
    for (const t of tokens) {
      if (t.dyn || !ENV_ASSIGN_RE.test(t.v)) break;
      const eq = t.v.indexOf("=");
      segEnv[t.v.slice(0, eq)] = t.v.slice(eq + 1);
    }
    const ctx = { cwd, segmentText, env: { ...env, ...segEnv }, processEnv, depth, stats };
    for (const start of commandStarts(tokens)) out.push(...analyzeCommandAt(tokens, start, ctx));
  }
  return out;
}

// 명령 전체에서 병합 대상 목록을 만든다. 병합 형태가 아니면 빈 배열.
export function mergeTargets(command, cwd, processEnv = process.env) {
  return analyzeText(command, cwd, {}, processEnv, 0, { raw: command, unquotedGh: 0, analyzedGh: 0 });
}

const STANDARD_FORM_HINT = "표준 형태로 다시 쓰세요: gh api -X PUT repos/<o>/<r>/pulls/<n>/merge -f sha=<40hex> 또는 gh pr merge <n> -R <o/r> --match-head-commit <40hex>. 병합과 무관하면 gh 명령을 빼고 다시 실행하세요.";

// RPL-533: 사람 확인 창(ask)을 낼 수 있는 hook 입력인지 본다. 하나라도 아니면 기존처럼 deny 를 유지한다.
// 허용 모드는 default·acceptEdits·auto 뿐이다(없음·plan·dontAsk·bypassPermissions·그 밖의 값은 거부).
// 서브에이전트 요청(agent_id 가 있음)은 사람 확인 없이 병합되지 않도록 거부한다.
// 명령은 표준 단일 형태만 허용한다: gh api -X PUT repos/<o>/<r>/pulls/<n>/merge -f merge_method=rebase -f sha=<HEAD> (-f 순서만 바뀜).
const ASK_PERMISSION_MODES = new Set(["default", "acceptEdits", "auto"]);
// 확인 창을 띄울 수 없는 이유(없으면 null). 사람에게 보이는 거부 문구에 그대로 넣는다.
export function askEnvelopeProblem(hookInput, targets) {
  const mode = hookInput?.permission_mode;
  if (!ASK_PERMISSION_MODES.has(mode)) return `권한 모드가 ${mode === undefined ? "없음" : mode}이어서 확인 창을 띄우지 않았습니다(default·acceptEdits·auto 만 가능)`;
  if (hookInput.agent_id !== undefined && hookInput.agent_id !== null && hookInput.agent_id !== "") return "하위 에이전트 요청이어서 확인 창을 띄우지 않았습니다";
  if (!Array.isArray(targets) || targets.length !== 1) return "병합 대상이 한 개가 아니어서 확인 창을 띄우지 않았습니다";
  const t = targets[0];
  if (!isSha(t.sha) || !isValidRepo(t.repo)) return "병합 대상 SHA 또는 저장소 이름이 올바르지 않아 확인 창을 띄우지 않았습니다";
  const tokens = String(hookInput.tool_input?.command ?? "").trim().split(/\s+/);
  const shape = "병합 명령이 표준 단일 형태가 아니어서 확인 창을 띄우지 않았습니다(gh api -X PUT repos/<o>/<r>/pulls/<n>/merge -f merge_method=rebase -f sha=<HEAD>)";
  if (tokens.length !== 9) return shape;
  if (tokens.slice(0, 5).join(" ") !== `gh api -X PUT repos/${t.repo}/pulls/${t.pr}/merge`) return shape;
  const pairs = new Set([`${tokens[5]} ${tokens[6]}`, `${tokens[7]} ${tokens[8]}`]);
  return pairs.size === 2 && pairs.has("-f merge_method=rebase") && pairs.has(`-f sha=${t.sha}`) ? null : shape;
}
export function askEnvelopeOk(hookInput, targets) {
  return askEnvelopeProblem(hookInput, targets) === null;
}

// 사람에게 보이는 문자열: 제어문자 제거, 큰따옴표는 작은따옴표로, 길이 제한(신뢰하지 않는 입력).
const askClean = (v, max) => String(v ?? "").replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, " ").replace(/"/g, "'").slice(0, max);

function askTitle(v, deps) {
  const raw = deps.prTitle ? deps.prTitle() : v.facts?.title;
  return askClean(String(raw ?? "").trim(), 80) || "(제목 없음)";
}

// 확인 카드 조건: 같은 HEAD 검수 기록(보호 경로는 advisory 여도 필수), 같은 HEAD 체크 전부 성공·건너뜀·중립(등록된 선택 검사의 취소만 optionalCheckVerdict 로 예외), 정책 경고 없음, 같은 저장소 PR.
// 통과하면 { ok: true, reason }, 아니면 { ok: false, message }(deny 사유).
function askGate({ t, v, base, branchPolicy, policy, deps, cwd, env }) {
  const fail = (message) => ({ ok: false, message });
  if ((branchPolicy?.warnings ?? []).length > 0 || (policy?.warnings ?? []).length > 0) return fail("정책 경고가 있어 확인 카드를 만들지 않습니다(fail-closed)");
  if (!v.facts || v.facts.headRepo !== t.repo || v.facts.baseRepo !== t.repo) return fail("포크 PR 이거나 저장소가 달라 확인 카드를 만들지 않습니다");
  const review = requiredReviewProblem({ repo: t.repo, pr: t.pr, sha: t.sha, branchPolicy, cwd, env, listComments: deps.listComments, force: true, forceMessage: v.reviewMessage });
  if (review) return fail(review);
  let raw;
  try {
    raw = deps.listChecks ? deps.listChecks() : listCheckRuns(t.repo, t.sha, cwd, env);
  } catch {
    raw = null;
  }
  const checks = checksProblem(raw);
  let checkLines = [`체크: ${raw?.check_runs?.length}개 모두 완료(성공·건너뜀·중립)`];
  if (checks) {
    const entries = optionalCheckEntries(branchPolicy, t.repo);
    if (entries.length === 0) return fail(checks);
    const x = optionalCheckVerdict({ raw, optional: deps.optionalReads?.() ?? null, entries, base, createdAt: v.facts.createdAt, landedAtMs: deps.policyLandedAt?.() ?? null });
    if (!x.ok) return fail(`${checks}. 선택 검사 예외도 쓰지 않습니다: ${x.message}`);
    checkLines = [
      `체크: 필수 ${x.requiredCount}개 성공, 통과하지 않은 선택 검사 ${x.unpassed.length}개`,
      ...x.unpassed.map((e) => `통과하지 않은 선택 검사: ${askClean(e.name, 100)}(취소 또는 시간 초과) · 등록 근거: ${askClean(e.basis, 200)}`),
      "위 선택 검사는 결과를 모르는 상태입니다. 끝까지 돌았다면 실패했을 수도 있습니다.",
      `건너뛴 검사 ${x.skipped.length}개${x.skipped.length > 0 ? `: ${x.skipped.map((s) => askClean(s, 200)).join(", ")}` : ""}`,
    ];
  }
  const names = v.ownerPaths.map((f) => askClean(f, 200));
  const more = names.length > 5 ? ` 외 ${names.length - 5}개` : "";
  const reason = [
    `[RPL-533] Owner 확인 카드: ${t.repo}#${t.pr} "${askTitle(v, deps)}"`,
    `대상 브랜치: ${base} · HEAD(전체 SHA): ${t.sha}`,
    `확인 시각(UTC): ${new Date().toISOString()}`,
    `Owner 확인 이유: ${askClean(v.confirmReason, 300)}`,
    `보호 확인 경로 ${names.length}개${names.length > 0 ? `: ${names.slice(0, 5).join(", ")}${more}` : ""}`,
    "검수: 같은 HEAD 의 검수 기록 있음(MERGE_READY, 작성자가 조직 구성원·협업자, Writer·Reviewer 분리). 이 기록은 실제 검수가 수행됐는지 증명하지 않습니다. Owner가 확인하세요.",
    ...checkLines,
    "허용하면 AI 가 이 HEAD 를 rebase 방식으로 병합합니다(merge_method=rebase, sha 고정). 허용하지 않으면 병합하지 않습니다.",
    "알려진 한계: 이 시각 이후의 검수·체크 철회는 반영되지 않습니다(허용 뒤 훅이 다시 확인하지 않습니다).",
  ].join("\n");
  return { ok: true, reason };
}

function askOutput(reason) {
  return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "ask", permissionDecisionReason: reason } };
}

function denyOutput(reason) {
  return {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: `[RPL-401] 병합 차단: ${reason}\n병합 경계(통합 브랜치·rebase·SHA 고정·Owner 확인 경로)를 확인하고, 검수 모드가 required 인 저장소라면 같은 HEAD 의 PR 검수 결과를 남기세요.`,
    },
  };
}

// hookInput: 훅 JSON 객체. 차단이면 hookSpecificOutput 객체, 그 밖이면 null.
// 2단계 문자 기준(깜빡 방지 범위): 원문에 따옴표 밖 gh 단어가 있고 병합 텍스트(merge, pulls/)가 있는데
// 따옴표 밖 gh 단어 수가 분류기가 확정한 gh 호출 수보다 많으면 판정 밖의 gh 호출이 있는 것이므로, 표준 병합이 함께 있어도 차단한다.
// deps.resolveBase: 테스트용 주입점. 기본값은 PR 사실(prefetch)의 base 이름이다. 병합 대상마다 한 번 호출되며(RPL-495 후속: 영수증 종류와 무관), 실패(null)는 거부다.
export function evaluateMergeBoundaryGuard(hookInput, env = process.env, deps = {}) {
  if (!hookInput || typeof hookInput !== "object" || hookInput.tool_name !== "Bash") return null;
  const command = hookInput.tool_input?.command;
  if (typeof command !== "string" || command === "") return null;
  const cwd = typeof hookInput.cwd === "string" && hookInput.cwd !== "" ? hookInput.cwd : process.cwd();
  try {
    const stats = { raw: command, unquotedGh: 0, analyzedGh: 0 };
    const targets = analyzeText(command, cwd, {}, env, 0, stats);
    const askEnvelope = askEnvelopeOk(hookInput, targets);
    let askInfo = null;
    let askTarget = null;
    // RPL-511: 통합 브랜치·병합 방식은 신뢰 기준(origin/dev)의 정책 파일에서 읽는다. 작업 트리(PR head)의 수정본은 쓰지 않는다.
    // 테스트 seam: deps.policyPath 를 주면 그 파일을 작업 트리 값으로 읽는다(deps.policyTrust 로 base-ref 도 고를 수 있다).
    // RPL-366 R3 B: 하네스 정책은 한 번 고정한 스냅샷에서 읽는다(브랜치 정책과 등급·경계 정책이 같은 SHA). 스냅샷을 못 얻으면 null → 실패 시 fail-safe.
    const harnessSnap = deps.policyPath ? null : (() => { try { return harnessSnapshot(DEFAULT_POLICY_PATH); } catch { return null; } })();
    const branchPolicy = deps.branchPolicy ?? (deps.policyPath
      ? loadBranchPolicy(deps.policyPath, { trust: deps.policyTrust ?? "file" })
      : loadBranchPolicy(DEFAULT_POLICY_PATH, { trust: "base-ref", snapshot: harnessSnap ?? undefined }));
    for (const t of targets) {
      if (t.problem) return denyOutput(t.problem);
      if (!isSha(t.sha)) return denyOutput("sha 인자가 없거나 40자리 소문자 hex가 아니어서 병합할 HEAD를 고정할 수 없습니다(SHA 고정 병합 규칙 위반)");
      // RPL-495 후속: base 를 한 번 정한다. 통합 브랜치가 아니면(main·그 밖·조회 실패) 영수증과 무관하게 거부한다.
      // RPL-533 #644 1b: PR 상세 읽기는 facts 한 번으로 모은다(base 이름·base SHA 를 따로 조회하지 않는다).
      // RPL-533 Delta N-3: PR 사실은 자식 프로세스에서 동시에 읽는다. 필수 읽기 실패는 정책 거부가 아니라 조회 실패로 먼저 말한다(N-4).
      const pre = deps.prFacts ? { facts: deps.prFacts(t) ?? null } : prefetchMergeFacts(t.repo, t.pr, t.sha, cwd, env, { epics: ownerConfirmEpics(t.repo, branchPolicy), optionalNames: optionalCheckEntries(branchPolicy, t.repo).map((e) => e.name) });
      const factsEarly = pre?.facts ?? null;
      if (!factsEarly) return denyOutput(`${t.repo}#${t.pr}: GitHub 조회 실패 또는 시간 초과로 PR 사실을 확인하지 못했습니다. 정책 거부가 아니므로 다시 실행하세요(fail-closed)`);
      // 읽기 성공분만 넘긴다. 없는 값은 기존 읽기 경로가 다시 읽고, 그때도 실패하면 fail-closed 로 거부한다.
      const pdeps = {
        ...deps,
        listComments: deps.listComments ?? (pre.comments ? () => pre.comments : undefined),
        listChecks: deps.listChecks ?? (pre.checks ? () => pre.checks : undefined),
        optionalReads: deps.optionalReads ?? (() => pre.optional ?? null),
        policyLandedAt: deps.policyLandedAt ?? (() => policyLandedAtMs(harnessSnap)),
      };
      const base = deps.resolveBase ? (deps.resolveBase() ?? null) : (factsEarly.baseRef ?? null);
      const target = classifyMergeBase(t.repo, base, branchPolicy);
      if (target.kind === null) return denyOutput(`${t.repo}#${t.pr}: ${target.message}`);
      const toEpic = target.kind === "epic";
      // 통합 브랜치 병합은 정책의 병합 방식(기본 rebase)만 일반 계약이다. merge(merge commit)는 순수 동기화로 판정된 PR 에서만 허용한다(RPL-526).
      // 생략·그 밖의 방식은 거부한다.
      const isSyncMerge = t.mergeMethod === SYNC_MERGE_METHOD && t.mergeMethod !== branchPolicy.mergeMethod;
      if (toEpic && t.mergeMethod !== branchPolicy.mergeMethod && !isSyncMerge) return denyOutput(`${t.repo}#${t.pr}: 에픽 병합은 merge_method=${branchPolicy.mergeMethod}, dev 동기화 PR 은 merge_method=${SYNC_MERGE_METHOD} 만 허용합니다(생략·다른 방식 거부)`);
      if (t.mergeMethod !== branchPolicy.mergeMethod && !isSyncMerge) return denyOutput(`${t.repo}#${t.pr}: 통합 브랜치 병합은 merge_method=${branchPolicy.mergeMethod}만 허용합니다(생략·다른 방식 거부)`);
      // RPL-366 MAJOR-02: 변경 파일 판정 기준은 API 의 실제 base SHA다(deps.resolveBaseSha 는 테스트용 주입점).
      const baseSha = deps.resolveBaseSha ? deps.resolveBaseSha() : (factsEarly?.baseSha ?? null);
      // RPL-526: PR 사실(head·base·main 끝·충돌·변경 파일)은 병합 직전 이 호출에서 다시 읽는다(HEAD/Base 변경 뒤 병합 방지).
      // RPL-526 B: Owner 승인 병합이 켜진 저장소도 같은 PR 사실(HEAD·Base·파일 목록)을 병합 직전에 고정해 판정한다.
      // RPL-526 M-02: 보호 판정은 Owner 기능 설정과 무관하게 모든 병합 대상에서 GitHub 사실로 한다(꺼져 있어도 보호 경로면 거부해야 하므로).
      const needFacts = true;
      const facts = needFacts ? factsEarly : null;
      // 거부 문구는 기존 계약 문구(merge_method=<정책 방식>만 허용)를 앞에 유지하고, 동기화 판정 사유를 뒤에 붙인다.
      const syncDeny = (reason) => denyOutput(toEpic
        ? `${t.repo}#${t.pr}: 에픽에 merge commit 은 dev 를 가져오는 동기화 PR 에만 허용합니다(${reason}). 일반 PR 이면 merge_method=${branchPolicy.mergeMethod} 로 다시 실행하세요`
        : `${t.repo}#${t.pr}: 통합 브랜치 병합은 merge_method=${branchPolicy.mergeMethod}만 허용합니다. 순수 동기화로 확인되지 않아 거부(${reason})`);
      // RPL-526 R2(M-04): 한 번 고정한 PR 사실의 Base 이름·Base SHA·HEAD 가 요청·검수 대상과 같아야 한다.
      if (needFacts && (facts === null || facts.baseSha !== (baseSha ?? null) || facts.baseRef !== base || facts.headSha !== t.sha)) {
        // RPL-526 B(환경 오류와 정책 거부 구분): 조회 자체가 실패한 것과 base·HEAD 가 실제로 바뀐 것을 다른 사유로 말한다.
        const reason = facts === null
          ? "PR 사실을 병합 직전에 다시 확인하지 못했거나 base·HEAD 가 바뀌었습니다(GitHub 조회 실패일 수 있음. 환경 확인 후 다시 실행, 정책 거부가 아닙니다)"
          : "PR 사실을 병합 직전에 다시 확인하지 못했거나 base·HEAD 가 바뀌었습니다";
        return isSyncMerge ? syncDeny(reason) : denyOutput(`${t.repo}#${t.pr}: ${reason}(거부)`);
      }
      if (isSyncMerge && toEpic) {
        const problem = epicSyncProblem(facts);
        // 사실을 못 읽은 경우는 아래 verifyMergeBoundary 가 다시 실행하라는 안내로 거부한다.
        if (problem && facts.epicSync) return syncDeny(problem);
      } else if (isSyncMerge) {
        let delta = null;
        try {
          delta = deps.delta ?? loadDeltaPolicy(DEFAULT_POLICY_PATH, { trust: "base-ref", snapshot: harnessSnap ?? undefined }).delta;
        } catch {
          delta = null;
        }
        const sync = pureSyncVerdict({ repo: t.repo, sha: t.sha, base, facts, delta });
        if (!sync.ok) return syncDeny(sync.reason);
      }
      // RPL-366 R2: 정책은 하네스 신뢰 ref 에서 읽는다. 테스트 seam(deps.policyPath)을 줄 때만 그 파일을 쓴다.
      // RPL-526 R2(M-01): 경로 허용 목록 판정은 verifyMergeBoundary 한 곳에서 한다(pr-finish 와 같은 판정).
      // 경로 허용 목록·Owner 확인 경로·Owner APPROVED·검수 모드 required 의 검수 결과를 한 함수(verifyMergeBoundary)에서 판정한다.
      const policy = deps.delta ? { delta: deps.delta } : (deps.policyPath
        ? loadDeltaPolicy(deps.policyPath, { trust: deps.policyTrust ?? "file" })
        : loadDeltaPolicy(DEFAULT_POLICY_PATH, { trust: "base-ref", snapshot: harnessSnap ?? undefined }));
      const v = verifyMergeBoundary({ repo: t.repo, pr: t.pr, sha: t.sha, base, baseSha: baseSha ?? undefined, branchPolicy, facts, policy, cwd, env, listReviews: pdeps.listReviews, listComments: pdeps.listComments, listChecks: pdeps.listChecks });
      if (!v.ok) {
        // RPL-533·RPL-629: Owner 승인 병합이 꺼진 보호 경로, 경로 허용 목록 밖 파일, Owner 확인으로 등록된 에픽만 사람 확인 카드로 넘긴다. 나머지 거부와 확인 조건 미달은 deny 다.
        if (v.code !== OWNER_CONFIRM_CODE) return denyOutput(`${t.repo}#${t.pr}: ${v.message} [${v.stopped_reason}]`);
        if (!askEnvelope) return denyOutput(`${t.repo}#${t.pr}: ${v.message} [${v.stopped_reason}] ${askEnvelopeProblem(hookInput, targets)}`);
        const gate = askGate({ t, v, base, branchPolicy, policy, deps: pdeps, cwd, env });
        if (!gate.ok) return denyOutput(`${t.repo}#${t.pr}: ${gate.message} [${OWNER_CONFIRM_CODE}]`);
        askInfo = gate;
        askTarget = t;
      }
    }
    if (stats.unquotedGh > stats.analyzedGh && MERGE_TEXT_RE.test(command)) {
      return denyOutput(`gh 호출을 허용 목록으로 확정할 수 없는 병합 텍스트가 있습니다. ${STANDARD_FORM_HINT}`);
    }
    if (askInfo) {
      // RPL-650: 확인 창을 낸 사실을 남긴다. 기록 실패는 판정을 바꾸지 않는다(ask 그대로).
      try {
        const rec = { stage: "requested", repo: askTarget.repo, pr: askTarget.pr, head: askTarget.sha, permission_mode: hookInput.permission_mode, tool_use_id: typeof hookInput.tool_use_id === "string" ? hookInput.tool_use_id : null };
        if (deps.audit) deps.audit(rec); else appendOwnerConfirmAudit(rec, env);
      } catch {
        // 기록 실패는 무시한다(판정 불변).
      }
      return askOutput(askInfo.reason);
    }
    return null;
  } catch {
    // 이 가드의 분석기는 해석 실패를 던지지 않고 결과(problem)로 돌려주므로, 여기 오는 것은 모두 내부 예외다.
    // fail-closed(RPL-364): 병합 신호가 보이거나 명령을 글자로 확정할 수 없으면 판정 실패 시 차단한다. 그 밖의 무관한 명령은 통과한다.
    if (guardRelevant({ tool_name: "Bash", tool_input: { command } }, "merge")) return denyOutput(`검수 기록 판정 중 오류가 나서 병합을 막았습니다. ${GUARD_RECOVERY_HINT}`);
    return null;
  }
}
