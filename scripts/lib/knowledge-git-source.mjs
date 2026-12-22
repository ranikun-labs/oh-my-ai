// RPL-608 2단계: 고정 커밋의 git 객체를 직접 읽는 원천(source).
// 기본 경로가 아니다. 임시 폴더를 만들 수 없을 때(resolve·show 가 종료 3이 나던 자리)에만 검토한다.
// 임시 폴더 방식은 checkout-index(속성·줄바꿈 변환) → git init(템플릿) → check-ignore(무시 규칙)를 거친다.
// 그 세 단계의 결과를 바꿀 수 있는 조건이 하나라도 있거나 확인할 수 없으면 거부하고, 호출자는 종료 3으로 끝낸다(fail-closed).
// 파일 시스템에 아무것도 쓰지 않는다.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

// walkMarkdown 과 같은 제외 디렉터리(knowledge-local.mjs 와 같은 값이어야 한다).
const SKIP_DIRS = new Set([".git", "node_modules", "source-inputs", "templates", ".github"]);
// 단순 이름 또는 폴더 줄만 허용한다(슬래시 중간, 와일드카드, 부정(!), 공백, CR, BOM 은 불확실).
const SIMPLE_PATTERN = /^[A-Za-z0-9._-]+\/?$/;
const MANIFEST = "knowledge-manifest.json";
const lower = s => s.toLowerCase();

// 결과에 영향이 없다고 확인한 GIT_* 환경 변수. 여기 없는 GIT_* 가 있으면 거부한다(모르는 변수는 불확실).
// GIT_CONFIG_COUNT·KEY·VALUE·PARAMETERS·GLOBAL·SYSTEM·NOSYSTEM 은 git config 조회에 그대로 반영되므로 실제 값으로 판단한다.
// GIT_DIR·GIT_WORK_TREE·GIT_INDEX_FILE 은 일부러 넣지 않았다: 임시 폴더 방식의 check-ignore 는 이 값을 지우지 않아 결과가 달라질 수 있다.
// GIT_CONFIG 도 넣지 않았다: git config 명령만 그 파일을 보게 되어 아래 설정 검사가 실제 설정을 놓친다.
const HARMLESS_ENV = /^GIT_(CONFIG_(COUNT|KEY_\d+|VALUE_\d+|PARAMETERS|GLOBAL|SYSTEM|NOSYSTEM)|SSL_\w+|SSH(_COMMAND|_VARIANT)?|ASKPASS|TERMINAL_PROMPT|EDITOR|SEQUENCE_EDITOR|PAGER|OPTIONAL_LOCKS|(AUTHOR|COMMITTER)_(NAME|EMAIL|DATE))$/;

// 체크아웃 바이트·무시·속성·템플릿·조건부 포함·객체 조회를 바꿀 수 있는 설정. 값과 무관하게 있으면 거부한다.
const UNSAFE_CONFIG = [
  /^core\.(autocrlf|eol|excludesfile|attributesfile|ignorecase|precomposeunicode|protecthfs|protectntfs)$/,
  /^init\.templatedir$/,
  /^attr\./,
  /^include\./,
  /^includeif\./,
  /^extensions\.partialclone$/,
  /^remote\.[\s\S]*\.promisor$/,
];

function gitRun(clone, args, { binary = false, input } = {}) {
  const env = { ...process.env };
  for (const k of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE"]) delete env[k];
  return spawnSync("git", ["-C", clone, ...args], { encoding: binary ? null : "utf8", env, input, maxBuffer: 256 * 1024 * 1024, timeout: 120000 });
}

// 없음이 확실할 때만 false. 권한 오류 같은 불확실한 실패는 예외로 올려 거부하게 한다.
function present(file) {
  try {
    fs.lstatSync(file);
    return true;
  } catch (e) {
    if (e.code === "ENOENT" || e.code === "ENOTDIR") return false;
    throw e;
  }
}

// 파일에 규칙 줄(빈 줄·# 주석이 아닌 줄)이 있는지.
function hasRuleLines(file) {
  if (!present(file)) return false;
  return fs.readFileSync(file, "utf8").split("\n").some(l => l.trim() && !l.startsWith("#"));
}

// 고정 커밋의 트리 항목. 읽지 못하면 null.
export function listTree(clone, sha) {
  const r = gitRun(clone, ["ls-tree", "-r", "-z", "--full-tree", sha]);
  if (r.status !== 0) return null;
  const out = [];
  for (const line of r.stdout.split("\0")) {
    if (!line) continue;
    const m = /^(\d+) (\w+) ([0-9a-f]+)\t([\s\S]*)$/.exec(line);
    if (!m) return null;
    out.push({ mode: m[1], type: m[2], oid: m[3], path: m[4] });
  }
  return out;
}

const isRegular = e => e.type === "blob" && (e.mode === "100644" || e.mode === "100755");
// walkMarkdown 과 같은 규칙: 일반 파일만, 제외 디렉터리 밑은 안 본다.
function isWalkedMarkdown(e) {
  return isRegular(e) && lower(e.path).endsWith(".md") && !e.path.split("/").slice(0, -1).some(d => SKIP_DIRS.has(d));
}

function checkConfig(clone, add) {
  // 종료 0 외에는 설정을 확인하지 못한 것이다.
  const list = gitRun(clone, ["config", "--null", "--name-only", "--list"]);
  if (list.status !== 0) return add("config_unreadable");
  for (const key of new Set(list.stdout.split("\0").filter(Boolean).map(lower))) {
    // 사유에는 섹션 이름만 남긴다(조건부 포함 경로·원격 이름은 출력하지 않는다).
    if (UNSAFE_CONFIG.some(re => re.test(key))) add(`config:${/^(core|init|extensions)\./.test(key) ? key : key.split(".")[0]}`);
  }
  // 불리언은 false·no·off·0 이 모두 거짓이라 git 이 해석한 값으로 본다. 종료 1 은 설정 없음.
  const links = gitRun(clone, ["config", "--type=bool", "--get", "core.symlinks"]);
  if (links.status !== 1 && !(links.status === 0 && links.stdout.trim() === "true")) add("config:core.symlinks");
}

function checkOutsideFiles(clone, tree, add) {
  // 사용자 무시·속성 파일. XDG 와 HOME 기본 위치를 둘 다 본다. 상대 경로는 기준 폴더가 달라 불확실하다.
  for (const [name, sub] of [["XDG_CONFIG_HOME", ["git"]], ["HOME", [".config", "git"]]]) {
    const dir = process.env[name];
    if (!dir) continue;
    if (!path.isAbsolute(dir)) add(`env:${name}`);
    for (const f of ["ignore", "attributes"]) if (present(path.join(dir, ...sub, f))) add(`user_file:${f}`);
  }
  // 시스템 속성 파일 위치는 git 이 알려 준다. 알려 주지 못하는 옛 git 은 불확실로 본다.
  const sys = gitRun(clone, ["var", "GIT_ATTR_SYSTEM"]);
  if (sys.status !== 0 || !path.isAbsolute(sys.stdout.trim())) add("system_attributes_unknown");
  else if (present(sys.stdout.trim())) add("system_attributes");

  // git init 이 복사하는 기본 템플릿. 설치 위치는 git 이 알려 주는 man 경로(<prefix>/share/man)에서 구한다.
  const man = gitRun(clone, ["--man-path"]);
  const tpl = man.status === 0 && path.isAbsolute(man.stdout.trim()) ? path.join(man.stdout.trim(), "..", "git-core", "templates") : null;
  if (!tpl || !present(tpl)) add("default_template_unknown");
  else if (present(path.join(tpl, "config")) || ["exclude", "attributes"].some(n => hasRuleLines(path.join(tpl, "info", n)))) add("default_template_rules");

  // 클론의 info 규칙.
  for (const rel of ["info/exclude", "info/attributes"]) {
    const p = gitRun(clone, ["rev-parse", "--git-path", rel]);
    if (p.status !== 0) add("git_path_unreadable");
    else if (hasRuleLines(path.resolve(clone, p.stdout.replace(/\n$/, "")))) add(`rules:${rel}`);
  }
  // 작업 폴더의 .gitattributes. 커밋되지 않았어도 checkout-index 변환에 쓰인다.
  const dirs = new Set([""]);
  for (const e of tree) for (let d = path.posix.dirname(e.path); d !== "."; d = path.posix.dirname(d)) dirs.add(d);
  if ([...dirs].some(d => present(path.join(clone, d, ".gitattributes")))) add("worktree_gitattributes");
}

function checkTree(clone, tree, add) {
  const seen = new Set();
  for (const e of tree) {
    const key = lower(e.path);
    const base = path.posix.basename(key);
    // 임시 폴더에 그대로 풀린다고 볼 수 없는 항목: 모르는 모드, 깨진 이름, git 이 거부하는 이름, 너무 긴 이름.
    if (!["100644", "100755", "120000", "160000"].includes(e.mode)) add("tree_mode");
    if (/[\\\ufffd]/.test(key) || key.split("/").some(c => /^(\.{0,2}|\.git|git~\d+|\.git[ .:].*)$/.test(c) || Buffer.byteLength(c) > 255)) add("tree_path");
    if (seen.has(key)) add("tree_case_collision");
    seen.add(key);
    if (base === ".gitattributes") add("gitattributes");
    if (base === ".gitignore" && (e.path !== ".gitignore" || !isRegular(e))) add("gitignore_not_root_file");
    // manifest 는 일반 파일이어야 한다(링크는 임시 폴더 방식이 따라가 읽는다). 아예 없으면 두 방식 모두 manifest_missing 이다.
    if (key.split("/")[0] === MANIFEST && !(e.path === MANIFEST && isRegular(e))) add("manifest_not_regular_file");
  }

  // 루트 .gitignore: 단순 이름·폴더 줄만. core.ignorecase 와 무관하게 항상 대소문자 구분 없이 비교한다.
  const root = tree.find(e => e.path === ".gitignore" && isRegular(e));
  if (!root) return;
  const r = gitRun(clone, ["cat-file", "blob", root.oid], { binary: true });
  if (r.status !== 0) return add("gitignore_unreadable");
  const parts = new Set(tree.filter(isWalkedMarkdown).flatMap(e => lower(e.path).split("/")));
  for (const line of r.stdout.toString("latin1").split("\n")) {
    if (line === "" || line.startsWith("#")) continue;
    if (!SIMPLE_PATTERN.test(line)) add("gitignore_complex_rule");
    else if (parts.has(lower(line.replace(/\/$/, "")))) add("gitignore_matches_doc");
  }
}

// 직접 읽기 가능 여부. 반환: { ok, reasons, tree }. ok=true 일 때만 createGitSource 를 쓴다. 예외를 던지지 않는다.
export function directReadEligibility(clone, sha) {
  const reasons = new Set();
  const add = r => void reasons.add(r);
  let tree = null;
  try {
    for (const [k, v] of Object.entries(process.env)) if (k.startsWith("GIT_") && v !== "" && !HARMLESS_ENV.test(k)) add(`env:${k}`);
    checkConfig(clone, add);
    tree = listTree(clone, sha);
    if (tree) {
      checkOutsideFiles(clone, tree, add);
      checkTree(clone, tree, add);
    } else add("tree_unreadable");
  } catch (e) {
    add(`exception:${e.code ?? "error"}`);
  }
  return { ok: reasons.size === 0, reasons: [...reasons], tree };
}

// 트리의 모든 blob 을 한 번에 읽는다. 문서가 아닌 blob 도 읽는다: 임시 폴더 방식은 하나라도 없거나 깨지면
// 그 저장소를 unreachable 로 두므로 직접 읽기도 같은 결과(예외 → unreachable)를 내야 한다.
function readAllBlobs(clone, tree) {
  const oids = [...new Set(tree.filter(e => e.type === "blob").map(e => e.oid))];
  const blobs = new Map();
  if (!oids.length) return blobs;
  const r = gitRun(clone, ["cat-file", "--batch"], { binary: true, input: oids.join("\n") + "\n" });
  if (r.status !== 0) throw new Error(`git 객체 읽기 실패 (${r.error?.code ?? `exit ${r.status}`})`);
  let pos = 0;
  for (const oid of oids) {
    const nl = r.stdout.indexOf(10, pos);
    const head = nl < 0 ? null : /^[0-9a-f]+ blob (\d+)$/.exec(r.stdout.toString("latin1", pos, nl));
    if (!head) throw new Error(`git 객체 없음 (${oid.slice(0, 12)})`);
    const end = nl + 1 + Number(head[1]);
    if (end >= r.stdout.length) throw new Error(`git 객체가 잘렸다 (${oid.slice(0, 12)})`);
    blobs.set(oid, r.stdout.subarray(nl + 1, end));
    pos = end + 1;
  }
  return blobs;
}

// 고정 커밋 원천. directReadEligibility 가 무시되는 문서가 없음을 확인한 뒤에만 쓰므로 isIgnored 는 항상 false 다.
// 객체를 읽지 못하면 예외를 던진다.
export function createGitSource(clone, tree) {
  const blobs = readAllBlobs(clone, tree);
  const files = new Map(tree.filter(isRegular).map(e => [e.path, e.oid]));
  return {
    listMarkdown: () => tree.filter(isWalkedMarkdown).map(e => e.path).sort(),
    readFile(rel) {
      if (!files.has(rel)) throw new Error(`no blob: ${rel}`);
      return blobs.get(files.get(rel)).toString("utf8");
    },
    exists: rel => files.has(rel),
    isIgnored: () => false,
  };
}
