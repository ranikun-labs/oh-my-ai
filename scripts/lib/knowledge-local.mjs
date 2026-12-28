// RPL-357 2단계: 로컬 파일 원천 어댑터. fs 와 git check-ignore 를 쓴다. 로컬 CLI 와 resolve 의 임시 트리가 쓴다.
// 기존 동작 유지: .gitignore 확인이 실패하면 경고만 남기고 거르지 않는다(fail-open). 서버 어댑터는 예외를 던진다(fail-closed).
// 예외: 제한 시간에 걸리면 IgnoreCheckTimeoutError 를 던진다. 거르지 않은 목록을 정상 결과처럼 내지 않기 위해서다(RPL-608).
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// 정본 후보에서 빼는 디렉터리: 원문 입력·템플릿·도구 디렉터리.
const SKIP_DIRS = new Set([".git", "node_modules", "source-inputs", "templates", ".github"]);

// 무시 판정 git 호출 하나의 제한 시간. 보통 1초 안에 끝난다.
const IGNORE_TIMEOUT_MS = 30000;

// 다른 저장소를 가리키게 만드는 git 환경 변수. 훅·별칭에서 실행하면 부모 git 이 물려준다.
const GIT_REPO_ENV = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY"];
export function withoutGitRepoEnv(env = process.env) {
  const clean = { ...env };
  for (const k of GIT_REPO_ENV) delete clean[k];
  return clean;
}

export class IgnoreCheckTimeoutError extends Error {
  constructor(ms) {
    super(`.gitignore 확인이 ${ms / 1000}초 안에 끝나지 않아 중단했다`);
    this.name = "IgnoreCheckTimeoutError";
    this.code = "IGNORE_CHECK_TIMEOUT";
  }
}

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

// git 을 제한 시간 안에서 실행한다. 멈춘 자식이 SIGTERM 을 무시해도 끝나도록 SIGKILL 을 쓴다.
function runGit(root, args, timeout, options) {
  const r = spawnSync("git", ["-C", root, ...args], { encoding: "utf8", timeout, killSignal: "SIGKILL", ...options });
  if (r.error?.code === "ETIMEDOUT") throw new IgnoreCheckTimeoutError(timeout);
  return r;
}

// 목록을 임시 파일에 담아 자식의 stdin 으로 연결한다(RPL-608).
// 네트워크를 끈 Codex 샌드박스는 shutdown(2)도 막는다. Node 의 input 은 소켓을 shutdown 해서 끝을 알리므로 자식이 끝없이 기다린다.
// 파일은 끝이 저절로 정해진다. 임시 파일을 만들 수 없으면 기존 input 방식을 쓰고, 멈추면 제한 시간이 끊는다.
function runGitWithStdin(root, args, timeout, text, env) {
  let dir = null;
  let fd = null;
  try {
    try {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), "ohmyai-ignore-"));
      const file = path.join(dir, "paths");
      fs.writeFileSync(file, text);
      fd = fs.openSync(file, "r");
    } catch {
      return runGit(root, args, timeout, { env, input: text });
    }
    return runGit(root, args, timeout, { env, stdio: [fd, "pipe", "pipe"] });
  } finally {
    if (fd !== null) fs.closeSync(fd);
    if (dir !== null) fs.rmSync(dir, { recursive: true, force: true });
  }
}

// git 이 무시하는 경로를 거른다. git 레포가 아니면 거르지 않고 경고만 남긴다.
function gitIgnored(root, rels, warn, timeout, env) {
  if (rels.length === 0) return new Set();
  const inside = runGit(root, ["rev-parse", "--is-inside-work-tree"], timeout, { env });
  if (inside.status !== 0) {
    warn(null, "not a git work tree: .gitignore filtering skipped");
    return new Set();
  }
  const r = runGitWithStdin(root, ["check-ignore", "--stdin", "-z"], timeout, rels.join("\0"), env);
  // exit 0: 일부 무시됨, 1: 무시 없음, 그 밖: 오류
  if (r.status !== 0 && r.status !== 1) {
    warn(null, `git check-ignore failed (exit ${r.status}): .gitignore filtering skipped`);
    return new Set();
  }
  return new Set(r.stdout.split("\0").filter(Boolean));
}

// 작업 폴더용(manifest·check·init). 무시 판정은 부모 git 환경을 그대로 쓴다. 고정 커밋을 푼 임시 트리는 아래 createSnapshotSource 로 읽는다.
// 디렉터리 하나를 knowledge-core 의 파일 원천으로 감싼다. 무시 판정은 목록 전체를 check-ignore 에 한 번에 넘긴다.
export function createLocalSource(root, { ignoreTimeoutMs = IGNORE_TIMEOUT_MS, env = process.env } = {}) {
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
      if (ignored === null) ignored = gitIgnored(root, all, report, ignoreTimeoutMs, env);
      return ignored.has(rel);
    },
  };
}

// 고정 커밋을 푼 임시 트리용. 임시 트리는 독립 저장소이므로 부모 git 환경을 항상 끊는다.
// 끊지 않으면 다른 저장소의 추적 목록으로 무시 여부를 판정해 무시 문서가 결과에 나온다.
export function createSnapshotSource(root, { ignoreTimeoutMs } = {}) {
  return createLocalSource(root, { ignoreTimeoutMs, env: withoutGitRepoEnv() });
}
