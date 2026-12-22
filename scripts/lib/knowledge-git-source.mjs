// RPL-608 2단계(수정): 고정 커밋의 git 객체를 직접 읽는 원천(source).
// 기본 경로가 아니다. 임시 폴더를 만들 수 없을 때(resolve·show 가 종료 3이 나던 자리)에만 검토한다.
// 조건이 하나라도 불확실하면 eligible=false 이고, 호출자는 기존처럼 종료 3으로 끝낸다(fail-closed).
// 직접 읽기는 무시·속성·설정 판정이 확실할 때만 쓴다. 파일 시스템에 아무것도 쓰지 않는다.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

// walkMarkdown 과 같은 제외 디렉터리(knowledge-local.mjs 와 같은 값이어야 한다).
const SKIP_DIRS = new Set([".git", "node_modules", "source-inputs", "templates", ".github"]);
// 단순 이름 또는 폴더 줄만 허용한다(슬래시 중간, 와일드카드, 부정(!), 공백, CR, BOM 은 불확실).
const SIMPLE_PATTERN = /^[A-Za-z0-9._-]+\/?$/;
const MANIFEST = "knowledge-manifest.json";
const SYSTEM_ATTR_FILES = ["/etc/gitattributes"];
const TEMPLATE_DIRS = ["/usr/share/git-core/templates", "/usr/local/share/git-core/templates"];
const lower = s => s.toLowerCase();

function gitRun(clone, args, { binary = false } = {}) {
  const env = { ...process.env };
  for (const k of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE"]) delete env[k];
  return spawnSync("git", ["-C", clone, ...args], { encoding: binary ? null : "utf8", env, maxBuffer: 256 * 1024 * 1024, timeout: 120000 });
}

// 설정 한 키 조회. 종료 0 은 설정됨, 1 은 없음. 그 밖의 종료 코드는 오류(불확실)다.
function configGet(clone, key) {
  const r = gitRun(clone, ["config", "--get", key]);
  if (r.status === 0) return { state: "set", value: r.stdout.trim() };
  if (r.status === 1) return { state: "unset", value: "" };
  return { state: "error", value: "" };
}

// 정규식에 맞는 설정 키가 있는지. 없음(1)만 "none"이고, 그 밖의 종료 코드는 불확실이다.
function configKeysMatch(clone, regexp) {
  const r = gitRun(clone, ["config", "--get-regexp", regexp]);
  if (r.status === 1) return "none";
  if (r.status === 0) return "set";
  return "error";
}

// 고정 커밋의 트리 항목. ls-tree -z 로 읽어 경로의 바이트 그대로 쓴다.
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

const isMarkdownPath = p => lower(p).endsWith(".md");
const dirsOf = p => p.split("/").slice(0, -1);
// walkMarkdown 과 같은 규칙: 일반 파일(100644·100755)만, 제외 디렉터리 밑은 안 본다.
function isWalkedMarkdown(e) {
  return e.type === "blob" && (e.mode === "100644" || e.mode === "100755") && isMarkdownPath(e.path) && !dirsOf(e.path).some(d => SKIP_DIRS.has(d));
}

// 파일에 주석이 아닌 줄이 있는지. 없는 파일은 규칙이 없다.
function hasRuleLines(file) {
  if (!fs.existsSync(file)) return false;
  return fs.readFileSync(file, "utf8").split("\n").some(l => l.trim() && !l.trim().startsWith("#"));
}

// 사용자 전역 무시·속성 파일 후보. XDG 와 HOME 기본 위치를 둘 다 본다(어느 쪽이든 있으면 불확실).
function userGitFiles(name) {
  const out = [];
  if (process.env.XDG_CONFIG_HOME) out.push(path.join(process.env.XDG_CONFIG_HOME, "git", name));
  if (process.env.HOME) out.push(path.join(process.env.HOME, ".config", "git", name));
  return out;
}

// 직접 읽기 가능 여부. 반환: { ok, reasons }. ok=true 일 때만 createGitSource 를 쓴다. 예외를 던지지 않는다.
export function directReadEligibility(clone, sha) {
  const reasons = [];
  const add = r => reasons.push(r);
  try {
    const tree = listTree(clone, sha);
    if (!tree) return { ok: false, reasons: ["tree_unreadable"] };

    // 환경: 템플릿·설정·속성 주입 경로. 하나라도 있으면 거부한다.
    // 설정 주입 환경(GIT_CONFIG_*)은 존재만으로 거부하지 않는다. git config 조회가 그 값까지 합쳐 돌려주므로 아래 키 검사가 실제 값을 본다.
    // 템플릿·속성 원천·객체 저장소 교체처럼 config 조회에 보이지 않는 환경은 거부한다.
    for (const v of ["GIT_TEMPLATE_DIR", "GIT_ATTR_SOURCE", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_COMMON_DIR", "GIT_NAMESPACE"]) {
      if (process.env[v] !== undefined && process.env[v] !== "") add(`env:${v}`);
    }
    // GIT_DIR·GIT_WORK_TREE·GIT_INDEX_FILE 은 gitRun 이 자식 프로세스에서 지운다(기존 코드와 같다). 그래서 거부하지 않는다.

    // 설정: 체크아웃 바이트·무시·속성·템플릿·조건부 포함을 바꿀 수 있는 키는 하나라도 있으면 거부한다.
    for (const key of ["core.autocrlf", "core.eol", "core.excludesFile", "core.attributesFile", "core.ignorecase", "init.templateDir"]) {
      const c = configGet(clone, key);
      if (c.state !== "unset") add(`config:${key}`);
    }
    const symlinks = configGet(clone, "core.symlinks");
    if (symlinks.state === "error" || (symlinks.state === "set" && lower(symlinks.value) === "false")) add("config:core.symlinks");
    for (const re of ["^include\\.", "^includeif\\."]) {
      const m = configKeysMatch(clone, re);
      if (m !== "none") add(`config:${re}`);
    }

    // 사용자·시스템·템플릿 파일: 무시 파일, 속성 파일, 템플릿의 info 규칙.
    for (const f of [...userGitFiles("ignore"), ...userGitFiles("attributes")]) if (fs.existsSync(f)) add("user_git_file");
    for (const f of SYSTEM_ATTR_FILES) if (fs.existsSync(f)) add("system_attributes");
    for (const d of TEMPLATE_DIRS) {
      if (hasRuleLines(path.join(d, "info", "exclude")) || hasRuleLines(path.join(d, "info", "attributes"))) add("default_template_rules");
    }

    // 클론의 info/exclude 와 info/attributes(주석 외 줄이 있으면 거부).
    for (const rel of ["info/exclude", "info/attributes"]) {
      const p = gitRun(clone, ["rev-parse", "--git-path", rel]);
      if (p.status !== 0) {
        add("git_path_unreadable");
        continue;
      }
      if (hasRuleLines(path.resolve(clone, p.stdout.trim()))) add(`rules:${rel}`);
    }

    // 트리: 속성 파일과 하위 무시 파일(대소문자 무관). manifest 는 일반 파일이어야 한다.
    for (const e of tree) {
      const base = lower(path.posix.basename(e.path));
      if (e.type === "blob" && base === ".gitattributes") add("gitattributes");
      if (e.type === "blob" && base === ".gitignore" && e.path !== ".gitignore") add("subdir_gitignore");
    }
    const manifest = tree.find(e => e.path === MANIFEST);
    if (!manifest || manifest.type !== "blob" || !(manifest.mode === "100644" || manifest.mode === "100755")) add("manifest_not_regular_file");

    // 루트 .gitignore: 단순 이름·폴더 줄만. 문서 경로 요소와 대소문자 무관하게 겹치면 거부한다.
    const root = tree.find(e => e.type === "blob" && e.path === ".gitignore");
    if (root) {
      const r = gitRun(clone, ["cat-file", "blob", root.oid], { binary: true });
      if (r.status !== 0) return { ok: false, reasons: ["gitignore_unreadable"] };
      const text = r.stdout.toString("latin1");
      if (text.startsWith("\u00ef\u00bb\u00bf")) add("gitignore_bom");
      const mdPaths = tree.filter(isWalkedMarkdown).map(e => lower(e.path));
      for (const line of text.split("\n")) {
        if (line === "" || line.startsWith("#")) continue;
        if (!SIMPLE_PATTERN.test(line)) {
          add("gitignore_complex_rule");
          break;
        }
        const name = lower(line.replace(/\/$/, ""));
        if (mdPaths.some(p => p.split("/").includes(name))) add("gitignore_matches_doc");
      }
    }
  } catch (e) {
    add(`exception:${e.code ?? "error"}`);
  }
  return { ok: reasons.length === 0, reasons };
}

// 고정 커밋 원천. 파일 시스템 쓰기 없음. isIgnored 는 eligible 확인 뒤에만 쓰므로 항상 false.
export function createGitSource(clone, sha, tree) {
  const byPath = new Map(tree.map(e => [e.path, e]));
  return {
    listMarkdown() {
      return tree.filter(isWalkedMarkdown).map(e => e.path).sort();
    },
    readFile(rel) {
      const e = byPath.get(rel);
      if (!e || e.type !== "blob") throw new Error(`no blob: ${rel}`);
      const r = gitRun(clone, ["cat-file", "blob", e.oid], { binary: true });
      if (r.status !== 0) throw new Error(`cat-file failed: ${rel}`);
      return r.stdout.toString("utf8");
    },
    exists(rel) {
      const e = byPath.get(rel);
      return Boolean(e && e.type === "blob");
    },
    isIgnored() {
      return false;
    },
  };
}
