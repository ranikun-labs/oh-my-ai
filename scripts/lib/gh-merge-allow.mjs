// RPL-332: PreToolUse(Bash) 판정 — 검수 고정 HEAD의 rebase 병합만 확인 창 없이 허용한다.
// 권한 glob(`pulls/*/merge -f sha=*`)은 추가 인자·`..` 경로·PR head 불일치를 막지 못했으므로(검수 FAIL) 훅으로 판정한다.
//
// 원칙: 이 모듈은 "허용"만 돌려준다. 그 밖의 모든 경우는 null → 호출자는 무출력(기본 확인 창 유지).
// 파싱 실패·fetch 오류·timeout·불일치 모두 null (fail-closed). deny는 내리지 않는다.
//
// 허용 조건 (모두 만족):
// - 명령 토큰이 정확히 아래 순서·형태다 (추가 토큰 없음):
//   gh api -X PUT repos/ranikun-labs/oh-my-ai/pulls/<1~6자리 숫자>/merge -f merge_method=rebase -f sha=<소문자 hex 40자>
// - 따옴표·셸 메타문자 없음 (tokenizeShellWords는 따옴표를 허용하므로 원문에서 별도로 거부한다)
// - GET으로 PR을 조회해 head.sha === 명령의 sha 이고 base.ref 가 rebaseAutoBases()(신뢰 기준 정책의 통합 브랜치, RPL-264) 중 하나다

import { execFileSync } from "node:child_process";
import { tokenizeShellWords } from "./gh-api-read-allow.mjs";
import { DEFAULT_POLICY_PATH, budgetTimeout, isIntegrationBase, isOwnerConfirmPath, loadActiveBranchPolicy, loadDeltaPolicy } from "./merge-boundary.mjs";

const REPO = "ranikun-labs/oh-my-ai";
const FETCH_TIMEOUT_MS = 4000;

// 원문에 따옴표가 하나라도 있으면 거부한다. 정확 형태는 따옴표 없이만 쓸 수 있다.
function hasQuote(command) {
  return command.includes("'") || command.includes('"');
}

// 정확히 한 형태만 허용. 맞으면 { pr, sha }, 아니면 null.
export function classifyRebaseMerge(command) {
  if (typeof command !== "string" || command.length === 0) return null;
  if (hasQuote(command)) return null;
  const tokens = tokenizeShellWords(command);
  // 정확 형태는 9토큰: gh api -X PUT <endpoint> -f merge_method=rebase -f sha=<sha>. 길이가 다르면 추가 인자이므로 거부.
  if (!tokens || tokens.length !== 9) return null;

  const [gh, api, x, put, endpoint, f1, mm, f2, sh] = tokens;
  if (gh !== "gh" || api !== "api" || x !== "-X" || put !== "PUT") return null;
  if (f1 !== "-f" || mm !== "merge_method=rebase" || f2 !== "-f") return null;

  const m = /^repos\/ranikun-labs\/oh-my-ai\/pulls\/([0-9]{1,6})\/merge$/.exec(endpoint);
  if (!m) return null;
  const s = /^sha=([0-9a-f]{40})$/.exec(sh);
  if (!s) return null;
  return { pr: Number(m[1]), sha: s[1] };
}

// 기본 fetch: gh 인증 경로로 PR 1건을 GET 한다. 인자 배열로 호출해 셸을 거치지 않는다.
export function fetchPullWithGh(pr) {
  const out = execFileSync("gh", ["api", `repos/${REPO}/pulls/${pr}`], {
    encoding: "utf8",
    killSignal: "SIGKILL", timeout: budgetTimeout(FETCH_TIMEOUT_MS),
    stdio: ["ignore", "pipe", "ignore"],
  });
  return JSON.parse(out);
}

// RPL-533 #644 1d: PR 파일 목록(한 페이지, 100개 미만이어야 끝까지 읽은 것으로 본다). 실패하면 throw.
export function fetchFilesWithGh(pr) {
  const out = execFileSync("gh", ["api", `repos/${REPO}/pulls/${pr}/files?per_page=100`], {
    encoding: "utf8",
    killSignal: "SIGKILL", timeout: budgetTimeout(FETCH_TIMEOUT_MS),
    stdio: ["ignore", "pipe", "ignore"],
  });
  return JSON.parse(out);
}

// RPL-264: rebase 자동 허용 base 는 신뢰 기준(origin/dev)의 integration_branches 에서 읽는다(판정 기준 단일화).
// 정책을 못 읽거나 경고가 있으면 비상 기준 dev 만 허용한다(fail-closed, RPL-612: 이전 master → dev). master 는 열지 않는다.
// 승격 이름(main 등)은 master 외에는 목록에 있어도 제외한다.
export function rebaseAutoBases({ loader = loadActiveBranchPolicy } = {}) {
  let bp;
  try {
    bp = loader();
  } catch {
    return ["dev"];
  }
  if (!bp || (bp.warnings ?? []).length > 0) return ["dev"];
  const list = Object.hasOwn(bp.integration.repos, REPO) ? bp.integration.repos[REPO] : bp.integration.default;
  return list.filter((b) => isIntegrationBase(REPO, b, bp)); // 병합 가드와 같은 판정 함수를 쓴다(RPL-629).
}
// 허용이면 { pr, sha }, 아니면 null. fetchPull은 테스트에서 주입한다.
export function decideRebaseMerge(command, { fetchPull = fetchPullWithGh, integrationBases, fetchFiles = fetchFilesWithGh, loadPolicy = () => loadDeltaPolicy(DEFAULT_POLICY_PATH, { trust: "base-ref" }) } = {}) {
  const parsed = classifyRebaseMerge(command);
  if (!parsed) return null;
  let pull;
  try {
    pull = fetchPull(parsed.pr);
  } catch {
    return null; // 네트워크·인증·timeout 오류 = 확인 창 유지
  }
  if (!pull || typeof pull !== "object") return null;
  if (pull.head?.sha !== parsed.sha) return null; // 검수한 HEAD와 현재 PR head가 다르면 거부
  const bases = integrationBases ?? rebaseAutoBases();
  if (!bases.includes(pull.base?.ref)) return null; // RPL-264: 통합 브랜치만. main(승격)은 정책과 무관하게 제외된다(rebaseAutoBases).
  // RPL-533 #644 1d: 보호 경로(Owner 확인 대상, 이름 변경 전 경로 포함)가 하나라도 있거나 파일 목록을 끝까지 못 읽으면
  // 자동 허용하지 않는다(무출력). 확인 창과 병합 가드의 판정을 그대로 쓰므로 목록을 따로 만들지 않는다.
  let files;
  let delta;
  try {
    files = fetchFiles(parsed.pr);
    delta = loadPolicy().delta;
  } catch {
    return null;
  }
  if (!Array.isArray(files) || files.length === 0 || files.length >= 100) return null;
  for (const f of files) {
    if (typeof f?.filename !== "string" || f.filename === "") return null;
    for (const name of [f.filename, f.previous_filename].filter((v) => typeof v === "string" && v !== "")) {
      if (isOwnerConfirmPath(name, { delta })) return null;
    }
  }
  return parsed;
}

// 훅 입력(JSON 객체)을 받아 허용이면 hookSpecificOutput 객체, 아니면 null.
export function rebaseMergeAllowOutput(hookInput, options) {
  if (!hookInput || typeof hookInput !== "object") return null;
  if (hookInput.tool_name !== "Bash") return null;
  const decision = decideRebaseMerge(hookInput.tool_input?.command, options);
  if (!decision) return null;
  return {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "allow",
      permissionDecisionReason: `RPL-332: 검수 고정 HEAD(${decision.sha.slice(0, 12)})의 rebase 병합만 자동 허용 (PR #${decision.pr}, rebase 통합 브랜치 대상)`,
    },
  };
}
