// RPL-357 2단계: 로컬 파일 원천 어댑터. fs 와 git check-ignore 를 쓴다. 로컬 CLI 와 resolve 의 임시 트리가 쓴다.
// 기존 동작 유지: .gitignore 확인이 실패하면 경고만 남기고 거르지 않는다(fail-open). 서버 어댑터는 예외를 던진다(fail-closed).
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

// 정본 후보에서 빼는 디렉터리: 원문 입력·템플릿·도구 디렉터리.
const SKIP_DIRS = new Set([".git", "node_modules", "source-inputs", "templates", ".github"]);

// ---------- scan ----------

function walkMarkdown(root) {
  const out = [];
  const stack = [""];
  while (stack.length) {
    const rel = stack.pop();
    const abs = path.join(root, rel);
    let entries;
    try {
      entries = fs.readdirSync(abs, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      const childRel = rel ? `${rel}/${e.name}` : e.name;
      // 심볼릭 링크는 따라가지 않는다(레포 밖 문서 유입 방지).
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name)) stack.push(childRel);
      } else if (e.isFile() && e.name.toLowerCase().endsWith(".md")) {
        out.push(childRel);
      }
    }
  }
  return out.sort();
}

// git 이 무시하는 경로를 거른다. git 레포가 아니면 거르지 않고 경고만 남긴다.
function gitIgnored(root, rels, warn) {
  if (rels.length === 0) return new Set();
  const inside = spawnSync("git", ["-C", root, "rev-parse", "--is-inside-work-tree"], { encoding: "utf8" });
  if (inside.status !== 0) {
    warn(null, "not a git work tree: .gitignore filtering skipped");
    return new Set();
  }
  const r = spawnSync("git", ["-C", root, "check-ignore", "--stdin", "-z"], { input: rels.join("\0"), encoding: "utf8" });
  // exit 0: 일부 무시됨, 1: 무시 없음, 그 밖: 오류
  if (r.status !== 0 && r.status !== 1) {
    warn(null, `git check-ignore failed (exit ${r.status}): .gitignore filtering skipped`);
    return new Set();
  }
  return new Set(r.stdout.split("\0").filter(Boolean));
}

// 디렉터리 하나를 knowledge-core 의 파일 원천으로 감싼다. 무시 판정은 목록 전체를 check-ignore 에 한 번에 넘긴다.
export function createLocalSource(root) {
  let all = [];
  let ignored = null;
  return {
    listMarkdown() {
      all = walkMarkdown(root);
      return all;
    },
    readFile(rel) {
      return fs.readFileSync(path.join(root, rel), "utf8");
    },
    exists(rel) {
      return fs.existsSync(path.join(root, rel));
    },
    isIgnored(rel, report) {
      if (ignored === null) ignored = gitIgnored(root, all, report);
      return ignored.has(rel);
    },
  };
}
