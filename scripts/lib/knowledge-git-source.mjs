// RPL-608 2단계: 고정 커밋의 git 객체를 직접 읽는 원천(source). 임시 폴더를 만들지 않는다(읽기 전용 TMPDIR 환경용).
// 조건부 직접 읽기: 무시(ignore) 판정이 "모든 문서에 대해 무시 대상 없음"으로 확실할 때만 쓴다.
// 하나라도 불확실하면 eligible=false 이고, 호출자는 기존 임시 폴더 방식을 쓴다(fail-closed).
// 기존 방식과 같은 결과여야 한다: 기존 방식은 체크아웃(checkout-index) 후 .gitignore 를 check-ignore 로 본다.
// 따라서 직접 읽기는 (1) 고정 커밋의 루트 .gitignore 가 단순 이름·폴더 줄뿐이고 (2) 어떤 문서 경로 요소와도 겹치지 않으며
// (3) 하위 .gitignore·.gitattributes·autocrlf/eol·전역/info 제외가 없고 (4) blob 바이트를 그대로 쓸 때만 허용한다.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

// walkMarkdown 과 같은 제외 디렉터리(knowledge-local.mjs 와 같은 값이어야 한다).
const SKIP_DIRS = new Set([".git", "node_modules", "source-inputs", "templates", ".github"]);
// 단순 이름 또는 폴더 줄만 허용한다(슬래시 중간, 와일드카드, 부정(!), 공백, CR, BOM 은 불확실로 본다).
const SIMPLE_PATTERN = /^[A-Za-z0-9._-]+\/?$/;

function gitRun(clone, args, { binary = false } = {}) {
  const env = { ...process.env };
  for (const k of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE"]) delete env[k];
  return spawnSync("git", ["-C", clone, ...args], { encoding: binary ? null : "utf8", env, maxBuffer: 256 * 1024 * 1024, timeout: 120000 });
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

const isMarkdownPath = p => p.toLowerCase().endsWith(".md");
const dirsOf = p => p.split("/").slice(0, -1);
// walkMarkdown 과 같은 규칙: 일반 파일(100644·100755)만, 제외 디렉터리 밑은 안 본다.
function isWalkedMarkdown(e) {
  return e.type === "blob" && (e.mode === "100644" || e.mode === "100755") && isMarkdownPath(e.path) && !dirsOf(e.path).some(d => SKIP_DIRS.has(d));
}

function userIgnoreFileExists() {
  const xdg = process.env.XDG_CONFIG_HOME || (process.env.HOME ? path.join(process.env.HOME, ".config") : null);
  return Boolean(xdg) && fs.existsSync(path.join(xdg, "git", "ignore"));
}

// 직접 읽기 가능 여부. 반환: { ok, reasons: [사유 코드] }. ok=true 일 때만 createGitSource 를 쓴다.
export function directReadEligibility(clone, sha) {
  const reasons = [];
  const tree = listTree(clone, sha);
  if (!tree) return { ok: false, reasons: ["tree_unreadable"] };

  // 설정: 줄바꿈 변환·속성·전역/시스템 제외가 체크아웃 바이트를 바꾸거나 무시 규칙을 더하면 직접 읽기 아님.
  for (const key of ["core.autocrlf", "core.eol", "core.excludesFile", "core.attributesFile"]) {
    const r = gitRun(clone, ["config", "--get", key]);
    if (r.status === 0 && r.stdout.trim() !== "") reasons.push(`config:${key}`);
  }
  if (userIgnoreFileExists()) reasons.push("default_user_ignore_file");

  // 클론의 info/exclude (주석 외 줄이 있으면 불확실).
  const ex = gitRun(clone, ["rev-parse", "--git-path", "info/exclude"]);
  if (ex.status === 0) {
    const p = path.resolve(clone, ex.stdout.trim());
    if (fs.existsSync(p) && fs.readFileSync(p, "utf8").split("\n").some(l => l.trim() && !l.trim().startsWith("#"))) reasons.push("info_exclude_rules");
  }

  const mdEntries = tree.filter(isWalkedMarkdown);
  for (const e of tree) {
    if (e.type === "blob" && path.posix.basename(e.path) === ".gitattributes") reasons.push("gitattributes");
    if (e.type === "blob" && path.posix.basename(e.path) === ".gitignore" && e.path !== ".gitignore") reasons.push("subdir_gitignore");
  }

  const root = tree.find(e => e.type === "blob" && e.path === ".gitignore");
  if (root) {
    const r = gitRun(clone, ["cat-file", "blob", root.oid], { binary: true });
    if (r.status !== 0) return { ok: false, reasons: ["gitignore_unreadable"] };
    const text = r.stdout.toString("latin1");
    if (text.startsWith("\u00ef\u00bb\u00bf")) reasons.push("gitignore_bom");
    for (const line of text.split("\n")) {
      if (line === "" || line.startsWith("#")) continue;
      if (!SIMPLE_PATTERN.test(line)) {
        reasons.push("gitignore_complex_rule");
        break;
      }
      const name = line.replace(/\/$/, "");
      // 단순 이름 규칙은 어느 깊이의 경로 요소와도 맞는다. 문서 경로 요소와 겹치면 무시 대상이 있으므로 불확실.
      if (mdEntries.some(e => e.path.split("/").includes(name))) reasons.push("gitignore_matches_doc");
    }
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
