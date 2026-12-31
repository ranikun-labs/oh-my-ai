// RPL-541 중앙 실행: 다른 저장소(Platform) PR 1건을 oh-my-ai 워크플로에서 AI 검수하기 전의 순수 판정 함수.
// 원칙:
// - 이 모듈은 네트워크·git·파일을 읽지 않는다. 호출자가 GitHub 공개 API 사실(facts)과 변경 파일 목록을 넘긴다.
// - 하나라도 어긋나거나 확인 불가면 호출 0회(fail-closed). 판정 사유를 모두 모은 뒤 결정한다.
// - 대상 저장소 코드는 실행하지 않는다. 이 모듈은 입력 검사만 한다.
// - 경로 등급의 정본은 classifyCentralPath 하나다. isCentralBlockedPath·judgeCentralPaths 는 이를 쓴다.
//   light: 허용 목록(docs/**.md, src/test/**) 안이고 단어 차단과 기존 보호 판정을 통과한 파일만 허용한다(기존 규칙 그대로).
//   deep: 막음(정규화 실패·비공개 파일·텍스트가 아닌 파일·알 수 없는 확장자) / 고위험(차단 단어·.github/·Terraform·SQL·보호 판정) / 일반(알려진 텍스트).
//   고위험은 검수를 받되 결과에 "필수 독립 검수와 Owner 확인을 대체하지 않음"을 표시한다.
// - 허용 저장소 목록(CENTRAL_REPOS)과 저장소별 대상 브랜치(centralAllowedBases)만 명시한다. 와일드카드·조직 전체 허용은 없다.
//   PR 파일 이름은 이 코드에 적지 않는다.
import { isProtectedAutoPath, loadAutoReviewPolicy } from "./auto-review.mjs";
import { privatePathKind } from "./auto-review-outbound.mjs";

// 중앙 검수 대상 공개 저장소 목록. oh-my-ai 자신(라벨 경로가 담당)과 비공개 저장소는 넣지 않는다.
export const CENTRAL_REPOS = Object.freeze([
  "ranikun-labs/platform-services",
  "ranikun-labs/platform-infra",
  "ranikun-labs/harness-foundation-docs",
  "ranikun-labs/oh-my-ai-fe",
  "ranikun-labs/design-system",
  "ranikun-labs/finance-harness-be",
  "ranikun-labs/finance-harness-fe",
  "ranikun-labs/finance-harness-docs",
  "ranikun-labs/finance-harness-architecture",
  "ranikun-labs/carelog-be",
  "ranikun-labs/carelog-fe",
  "ranikun-labs/carelog-architecture",
  "ranikun-labs/shared-ai-architecture",
  "ranikun-labs/react-product-foundation",
]);
export const CENTRAL_DEPTHS = Object.freeze(["light", "deep"]);
export const CENTRAL_BASE_BRANCH = "dev";
// 저장소별 대상 브랜치. 기본은 dev 이고, 명시한 저장소만 다른 브랜치를 더한다(design-system: main 에 실제로 PR).
const CENTRAL_BRANCH_OVERRIDES = Object.freeze({ "ranikun-labs/design-system": Object.freeze(["dev", "main"]) });
export function centralAllowedBases(repo) {
  if (!CENTRAL_REPOS.includes(repo)) return null;
  return CENTRAL_BRANCH_OVERRIDES[repo] ?? Object.freeze([CENTRAL_BASE_BRANCH]);
}

const FULL_SHA = /^[0-9a-f]{40}$/;
// 대상 저장소용 차단(대소문자 무시). 인증·권한·IAM·OAuth·토큰·비밀·identity·migration·DB schema·삭제/erase/withdrawal·배포 워크플로·Terraform·보안 설정.
const CENTRAL_BLOCK_RE = new RegExp(
  [
    // 인증·권한·세션·신원 계열(JWT·OIDC·블랙리스트 등 실제 파일명에서 확인한 낱말 포함)
    "auth", "permission", "rbac", "iam", "oauth", "oidc", "jwt", "jwk", "token", "secret", "password", "credential",
    "identity", "trust", "admin", "session", "login", "blacklist", "grant", "revok", "revoc",
    // 삭제·파기·정책·부트스트랩 계열
    "migration", "schema", "eras", "releas", "terraform", "withdraw", "delete", "destroy", "purge", "policy", "policies", "bootstrap",
    "deploy", "security", "cors", "csp",
    // 경로·확장자: CI 설정 전체, Terraform·HCL 설정, 스키마·인증서·키 파일
    "\\.github/", "\\.tf$", "\\.tfvars", "\\.hcl", "\\.sql$", "\\.pem$", "\\.key$", "(^|/)terraform/",
  ].join("|"),
  "i",
);

// 텍스트 확장자(소문자 비교). deep 의 일반 등급 판정에만 쓴다.
const TEXT_EXT = new Set([
  "kt", "kts", "java", "ts", "tsx", "js", "jsx", "mjs", "cjs", "css", "scss", "html", "vue", "svelte",
  "json", "yml", "yaml", "toml", "properties", "xml", "md", "txt", "sh", "py", "gradle", "graphql", "proto",
  "go", "rs", "cs", "swift", "scala", "dart", "rb", "php", "ini", "cfg", "conf", "csv", "tf", "hcl", "sql",
  // RPL-541 텍스트 형식 보완: 모듈 설정·JSON with comments·sha256 매니페스트(내용은 해시 목록 텍스트)
  "mts", "cts", "jsonc", "sha256",
]);
// 확장자 없이도 일반으로 보는 이름(대소문자 그대로 비교).
// RPL-541 텍스트 형식 보완: 버전 파일·런타임 버전 고정·포매터 무시 목록·스프링 자동 설정 목록.
const TEXT_NAMES = new Set(["Dockerfile", "Makefile", "gradlew", "CODEOWNERS", ".gitignore", ".editorconfig", "VERSION", ".nvmrc", ".node-version", ".prettierignore", "spring.factories"]);
// 텍스트가 아닌 파일(이미지·압축·실행·폰트·미디어). deep 에서 막는다.
const BINARY_EXT_RE = /\.(?:png|jpe?g|gif|webp|ico|bmp|pdf|zip|gz|tgz|tar|jar|war|ear|class|so|dylib|dll|exe|bin|woff2?|ttf|otf|eot|mp[34]|mov|wav)$/i;

const block = (reason) => ({ allowed: false, tier: "막음", reason });
const normalizationFailed = (p) =>
  typeof p !== "string" || p === "" || p.startsWith("/") || p.includes("\\") || p.split("/").some((s) => s === "" || s === "." || s === "..");
// 기존 보호 판정(정본)을 세 가지로 돌려준다. 정책을 못 읽거나, 판정이 예외를 내거나, boolean 이 아니면 "fail"(막음, 보호 판정 실패).
// deps 는 시험에서 판정 함수와 정책 로더를 바꿔 끼우는 자리다(기본값은 정본).
const DEFAULT_DEPS = Object.freeze({ judge: isProtectedAutoPath, loadPolicy: loadAutoReviewPolicy });
export function protectionOf(p, deps = DEFAULT_DEPS) {
  let policy;
  try {
    policy = deps.loadPolicy();
  } catch {
    return "fail";
  }
  // 정책이 없으면 isProtectedAutoPath 는 모든 경로를 보호로 돌려준다. 그 상태를 허용으로 해석하지 않도록 먼저 막는다.
  if (!policy || typeof policy !== "object" || Array.isArray(policy)) return "fail";
  try {
    const v = deps.judge(p, policy);
    if (typeof v !== "boolean") return "fail";
    return v ? "protected" : "open";
  } catch {
    return "fail";
  }
}
function isKnownText(p) {
  const base = p.split("/").pop();
  const ext = /\.([^.]+)$/.exec(base);
  if (ext && TEXT_EXT.has(ext[1].toLowerCase())) return true;
  if (TEXT_NAMES.has(base)) return true;
  // scripts/·bin/ 바로 아래의 확장자 없는 파일(실행 스크립트)은 일반으로 본다.
  return !base.includes(".") && /^(?:scripts|bin)\//.test(p);
}

// 허용 목록(light 의 기준). docs/ 아래 .md 와 src/test/ 아래 파일뿐이다.
export const CENTRAL_ALLOWED_RE = /^(docs\/.+\.md|(.+\/)?src\/test\/.+)$/;
export function isCentralAllowedPath(p) {
  return typeof p === "string" && CENTRAL_ALLOWED_RE.test(p);
}

// 경로 등급 정본. depth 가 deep 이면 3등급, 그 밖(light·없음)은 기존 허용 목록 규칙이다.
// 반환: { allowed, tier: "막음"|"고위험"|"일반"|"light", reason }
export function classifyCentralPath(p, depth, deps = DEFAULT_DEPS) {
  if (normalizationFailed(p)) return block("경로 정규화 실패");
  if (depth !== "deep") {
    if (!isCentralAllowedPath(p)) return block("허용 목록 밖");
    if (CENTRAL_BLOCK_RE.test(p)) return block("차단 단어 포함");
    const pr = protectionOf(p, deps);
    if (pr === "fail") return block("보호 판정 실패");
    if (pr === "protected") return block("기존 보호 경로");
    return { allowed: true, tier: "light", reason: "허용 목록 안" };
  }
  if (privatePathKind(p) !== null) return block("비공개 자료 파일");
  if (BINARY_EXT_RE.test(p)) return block("텍스트가 아닌 파일");
  // 알 수 없는 형식은 단어가 맞아도 항상 막는다(고위험보다 먼저 본다).
  if (!isKnownText(p)) return block("알 수 없는 확장자 또는 형식");
  const pr = protectionOf(p, deps);
  if (pr === "fail") return block("보호 판정 실패");
  if (CENTRAL_BLOCK_RE.test(p) || pr === "protected") return { allowed: true, tier: "고위험", reason: "고위험 경로" };
  return { allowed: true, tier: "일반", reason: "알려진 텍스트 파일" };
}

// 차단 판정. depth 를 주지 않으면 light(기존 규칙)다. true 면 차단이다.
export function isCentralBlockedPath(p, depth) {
  return !classifyCentralPath(p, depth).allowed;
}

// 입력 검사. repo 는 허용 목록 문자열과 정확히 같아야 하고, pr 은 양의 정수(숫자 문자열 허용), depth 는 light|deep 이다.
export function parseCentralInput({ repo, pr, depth, head } = {}) {
  const reasons = [];
  if (!CENTRAL_REPOS.includes(repo)) reasons.push("저장소가 허용 목록 밖");
  // PR 번호는 첫 자리가 1~9이고 최대 9자리인 숫자 문자열(또는 그 숫자)만 받는다. 0·앞자리 0·부호·공백·문자는 막는다.
  const prText = typeof pr === "number" && Number.isSafeInteger(pr) ? String(pr) : typeof pr === "string" ? pr : "";
  const prOk = /^[1-9][0-9]{0,8}$/.test(prText);
  const prNum = prOk ? Number(prText) : NaN;
  if (!prOk) reasons.push("PR 번호 형식 오류(1~9로 시작하는 숫자 9자리 이내)");
  if (!CENTRAL_DEPTHS.includes(depth)) reasons.push("깊이가 light·deep 이 아님");
  if (typeof head !== "string" || !FULL_SHA.test(head)) reasons.push("고정 HEAD 가 소문자 40자 전체 SHA 가 아님");
  return reasons.length === 0
    ? { ok: true, reasons, input: { repo, pr: prNum, depth, head } }
    : { ok: false, reasons, input: null };
}

// 대상 PR 사실 검사. facts 가 null 이면(조회 실패) 판정 불가로 막는다.
// facts: { state, merged, baseRef, fork, visibility, headSha }. merged 는 참고용(검수 대상 열림 요건과 별개로 기록만 한다).
export function judgeCentralFacts(facts, input) {
  const reasons = [];
  if (!input || typeof input !== "object") return { ok: false, reasons: ["입력 없음(판정 불가)"] };
  if (!facts || typeof facts !== "object") return { ok: false, reasons: ["대상 PR 사실 조회 실패(판정 불가)"] };
  if (facts.state !== "open") reasons.push("대상 PR 이 열려 있지 않음");
  const allowed = centralAllowedBases(input.repo);
  if (!allowed || !allowed.includes(facts.baseRef)) reasons.push("대상 브랜치가 허용 목록 밖");
  if (facts.fork !== false) reasons.push("포크 PR(또는 확인 불가)");
  if (facts.visibility !== "public") reasons.push("저장소가 공개가 아니거나 확인 불가");
  if (facts.headSha !== input.head) reasons.push("GitHub 의 현재 HEAD 가 입력 HEAD 와 다름(또는 확인 불가)");
  return { ok: reasons.length === 0, reasons };
}

// 변경 파일 목록 판정. 목록이 비었거나 확인 불가면 막는다. deep 이면 고위험 파일 목록을 함께 돌려준다.
// 막힘 사유에는 등급과 파일 경로를 최대 3개만 쓴다.
export function judgeCentralPaths(paths, depth) {
  if (!Array.isArray(paths) || paths.length === 0) return { ok: false, blocked: [], high_risk: [], reasons: ["변경 파일 확인 불가"] };
  const cls = paths.map((p) => ({ p, c: classifyCentralPath(p, depth) }));
  const blocked = cls.filter((x) => !x.c.allowed);
  const high_risk = cls.filter((x) => x.c.allowed && x.c.tier === "고위험").map((x) => x.p);
  return blocked.length === 0
    ? { ok: true, blocked: [], high_risk, reasons: [] }
    : {
        ok: false,
        blocked: blocked.map((x) => x.p),
        high_risk,
        reasons: [`차단 경로 포함(BLOCKED, 로컬 독립 검수 사용): ${blocked.slice(0, 3).map((x) => `${x.c.tier} ${x.p}`).join(", ")}`],
      };
}

// RPL-541 중앙 DELTA 기준점 줄. 실행이 끝나면 main 이 stdout 에 쓰고, 다음 실행이 job 로그에서 찾아 기준점으로 쓴다.
// 적격 조건은 라벨 경로(auto-review-advisory.yml 의 이전 검수 HEAD 찾기)와 같다: COMPLETED, verdict MERGE_READY·CHANGES_REQUIRED,
// 합류점 전체 SHA, 프롬프트 v4 이상, 확인 범위 9개 중 확인 1개 이상·미확인 0개·확인+해당 없음 9개.
// 모델 이름은 쓰지 않는다(라벨 경로와 달리 depth·프롬프트 버전으로 비교한다).
const BASELINE_PREFIX = "auto-review-central-baseline: v1 ";
const PROMPT_RE = /^auto-review-prompt-v([0-9]+)$/;
export function centralBaselineLine({ result, repo, pr, head, depth, promptVersion }) {
  if (!result || typeof result !== "object") return null;
  if (result.status !== "COMPLETED") return null;
  if (result.verdict !== "MERGE_READY" && result.verdict !== "CHANGES_REQUIRED") return null;
  if (result.repo !== repo || result.pr !== pr || result.head_sha !== head) return null;
  if (!CENTRAL_DEPTHS.includes(depth) || typeof promptVersion !== "string") return null;
  const mb = result.scope?.merge_base;
  if (typeof mb !== "string" || !FULL_SHA.test(mb)) return null;
  const pv = typeof result.prompt_version === "string" ? PROMPT_RE.exec(result.prompt_version) : null;
  if (!pv || Number(pv[1]) < 4 || result.prompt_version !== promptVersion) return null;
  const c = result.coverage;
  const total = 9;
  if (!c || !Array.isArray(c.items) || c.items.length !== total) return null;
  if (!(c.checked >= 1) || c.not_checked !== 0 || c.checked + c.not_applicable !== total) return null;
  return `${BASELINE_PREFIX}repo=${repo} pr=${pr} head=${head} depth=${depth} merge_base=${mb} prompt=${promptVersion}`;
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
// 로그에서 기준점 줄을 찾는다. 타임스탬프를 떼고 줄 전체가 정확히 맞아야 하며, 정확히 1개여야 한다.
// [검수] 접두어 줄은 모델·PR 글이 만들 수 있으므로 절대 인정하지 않는다. 찾지 못하면 null.
export function findCentralBaseline(logText, expect) {
  if (typeof logText !== "string" || !expect) return null;
  const re = new RegExp(
    `^${escapeRe(BASELINE_PREFIX)}repo=${escapeRe(expect.repo)} pr=${expect.pr} head=${expect.head} depth=${expect.depth} merge_base=([0-9a-f]{40}) prompt=${escapeRe(expect.promptVersion)}$`,
  );
  const found = [];
  for (const raw of logText.split(/\r\n|\n|\r/)) {
    // 실제 로그는 줄 맨 앞에 BOM 이 붙을 수 있고, 각 줄에 타임스탬프가 붙는다.
    const line = raw.replace(/^\uFEFF/, "").replace(/^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:.]+Z /, "");
    if (line.startsWith("[검수] ")) continue;
    const m = re.exec(line);
    if (m) found.push(m[1]);
  }
  return found.length === 1 ? found[0] : null;
}

// 기준점 후보: 같은 저장소·PR·깊이, 다른 HEAD, 현재보다 작은 실행 번호, 성공, dev 실행만 최신순으로 최대 5개.
export const CENTRAL_BASELINE_CANDIDATES = 5;
export function centralBaselineCandidates(runs, { repo, pr, head, depth, currentRunId }) {
  if (!Array.isArray(runs)) return [];
  const out = [];
  for (const r of runs) {
    if (!r || typeof r.display_title !== "string" || !Number.isSafeInteger(r.id)) continue;
    const m = /^central:([^#\s]+\/[^#\s]+)#([1-9][0-9]{0,8})@([0-9a-f]{40}):(light|deep)$/.exec(r.display_title);
    if (!m) continue;
    if (m[1] !== repo || m[2] !== String(pr) || m[4] !== depth || m[3] === head) continue;
    if (!(r.id < currentRunId) || r.conclusion !== "success" || r.head_branch !== "dev") continue;
    out.push({ id: r.id, head: m[3] });
  }
  return out.sort((a, b) => b.id - a.id).slice(0, CENTRAL_BASELINE_CANDIDATES);
}

// 중복 호출 방지 키. 외부 저장소에는 표시 댓글을 남기지 않으므로 실행 이름(run-name)에 이 값을 넣고 이전 실행을 조회한다.
// 깊이와 무관한 같은 저장소·PR·HEAD 키(RPL-541 A). light 와 deep 이 같은 HEAD 에 유료 호출을 두 번 하지 않게 중복 판정은 이 키로 한다.
export function centralHeadKey(input) {
  return `central:${input.repo}#${input.pr}@${input.head}`;
}
// 실행 이름(표시용)은 깊이까지 포함한다.
export function centralDedupeKey(input) {
  return `central:${input.repo}#${input.pr}@${input.head}:${input.depth}`;
}

// 전체 판정. priorRuns 는 같은 run-name 키를 가진 이전 실행의 상태 목록(["success","failure",...] 형태, 또는 조회 실패면 null).
// 이전 실행 조회가 실패하면 중복 여부를 알 수 없으므로 호출하지 않는다(fail-closed).
export function decideCentralRun({ repo, pr, depth, head, facts, paths, priorRuns }) {
  const parsed = parseCentralInput({ repo, pr, depth, head });
  if (!parsed.ok) return { call: false, reasons: parsed.reasons, dedupeKey: null, highRisk: [] };
  const reasons = [...judgeCentralFacts(facts, parsed.input).reasons];
  const p = judgeCentralPaths(paths, depth);
  reasons.push(...p.reasons);
  const key = centralDedupeKey(parsed.input);
  if (priorRuns === null || !Array.isArray(priorRuns)) reasons.push("이전 실행 조회 실패(중복 여부 확인 불가)");
  // 이전 실행이 실패로 끝났어도 유료 호출이 있었는지 단순하게 구분할 수 없으므로 의심스러우면 막는다(한계: NOT_RUN 재실행도 막힌다).
  else if (priorRuns.length > 0) reasons.push("같은 저장소·PR·HEAD의 이전 실행이 있음(중복 호출 방지, 실패 실행 포함)");
  return { call: reasons.length === 0, reasons, dedupeKey: key, highRisk: p.high_risk };
}
