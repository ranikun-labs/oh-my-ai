// RPL-357 2단계: 로컬 파일 원천 어댑터. fs 와 git check-ignore 를 쓴다. 로컬 CLI 와 resolve 의 임시 트리가 쓴다.
// .gitignore 확인이 실패할 때(knowledge-mcp-tools.md §3):
//  - 작업 폴더(createLocalSource: manifest·check·init)는 경고만 남기고 거르지 않는다(fail-open).
//  - 고정 커밋(createSnapshotSource: resolve·show·candidates·검토 중)은 IgnoreCheckError 를 던진다(fail-closed). 무시 문서가 결과에 나오지 않게 한다.
// 작업 폴더도 제한 시간에 걸리면 IgnoreCheckTimeoutError 를 던진다. 거르지 않은 목록을 정상 결과처럼 내지 않기 위해서다(RPL-608).
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// 정본 후보에서 빼는 디렉터리: 원문 입력·템플릿·도구 디렉터리.
const SKIP_DIRS = new Set([".git", "node_modules", "source-inputs", "templates", ".github"]);

// 무시 판정 git 호출 하나의 제한 시간. 보통 1초 안에 끝난다.
const IGNORE_TIMEOUT_MS = 30000;

// 다른 저장소를 가리키거나(앞 다섯 개) 경로 해석을 바꾸는(PATHSPECS) git 환경 변수. 훅·별칭에서 실행하면 부모 git 이 물려준다.
// check-ignore 는 PATHSPECS 변수가 있으면 거부한다. 남겨 두면 정상 저장소까지 결과에서 빠진다.
const GIT_REPO_ENV = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY", "GIT_LITERAL_PATHSPECS", "GIT_GLOB_PATHSPECS", "GIT_NOGLOB_PATHSPECS", "GIT_ICASE_PATHSPECS"];
export function withoutGitRepoEnv(env = process.env) {
  const clean = { ...env };
  for (const k of GIT_REPO_ENV) delete clean[k];
  return clean;
}

const RUN_ERRORS = { ENOBUFS: "출력이 상한을 넘어 잘림", ENOENT: "git 을 찾을 수 없음", EACCES: "git 실행 권한이 없음", ETIMEDOUT: "시간 초과" };
// git 이 끝까지 실행되지 못했으면 그 사유, 스스로 종료 코드를 냈으면 null. 종료 코드의 뜻은 부르는 쪽이 정한다.
// error 를 status 보다 먼저 본다. 출력이 잘리거나 시간이 넘어도 자식이 이미 0 으로 끝났으면 status 가 0 이다.
export function gitRunFailure(r) {
  if (r.error) return `git 실행 실패: ${RUN_ERRORS[r.error.code] ?? "알 수 없는 오류"} (${r.error.code ?? r.error.name})`;
  if (r.status === null) return `git 이 신호로 중단됨 (${r.signal})`;
  return null;
}

// 무시 여부를 확인하지 못했다. reason 은 git 이 실패한 모습이다.
export class IgnoreCheckError extends Error {
  constructor(reason, message = `.gitignore 무시 여부를 확인하지 못했다 (${reason})`) {
    super(message);
    this.name = "IgnoreCheckError";
    this.code = "IGNORE_CHECK_FAILED";
    this.reason = reason;
  }
}

export class IgnoreCheckTimeoutError extends IgnoreCheckError {
  constructor(ms) {
    super("timeout", `.gitignore 확인이 ${ms / 1000}초 안에 끝나지 않아 중단했다`);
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
  // 잘린 목록을 쓰면 빠진 경로가 "무시 대상 아님"이 된다.
  const failure = gitRunFailure(r);
  if (failure) throw new IgnoreCheckError(`git ${args[0]} failed: ${failure}`);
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

// git 이 무시하는 경로를 고른다. 확인하지 못하면 IgnoreCheckError 를 던지고, 어떻게 다룰지는 원천이 정한다.
function gitIgnored(root, rels, timeout, env) {
  if (rels.length === 0) return new Set();
  const inside = runGit(root, ["rev-parse", "--is-inside-work-tree"], timeout, { env });
  if (inside.status !== 0) throw new IgnoreCheckError("not a git work tree");
  // 앞에 ./ 를 붙인다. ':' 로 시작하는 이름을 git 이 특수 문법으로 읽지 않게 한다. 출력은 넘긴 글자 그대로 돌아온다.
  const r = runGitWithStdin(root, ["check-ignore", "--stdin", "-z"], timeout, rels.map(rel => `./${rel}`).join("\0"), env);
  // exit 0: 일부 무시됨, 1: 무시 없음, 그 밖: 오류
  if (r.status !== 0 && r.status !== 1) throw new IgnoreCheckError(`git check-ignore failed (exit ${r.status})`);
  return new Set(r.stdout.split("\0").filter(Boolean).map(p => p.slice(2)));
}

// 작업 폴더용(manifest·check·init). 무시 판정은 부모 git 환경을 그대로 쓴다. 고정 커밋을 푼 임시 트리는 아래 createSnapshotSource 로 읽는다.
// 디렉터리 하나를 knowledge-core 의 파일 원천으로 감싼다. 무시 판정은 목록 전체를 check-ignore 에 한 번에 넘긴다.
export function createLocalSource(root, { ignoreTimeoutMs = IGNORE_TIMEOUT_MS, env = process.env, failClosed = false } = {}) {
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
      if (ignored === null) {
        try {
          ignored = gitIgnored(root, all, ignoreTimeoutMs, env);
        } catch (e) {
          if (failClosed || !(e instanceof IgnoreCheckError) || e instanceof IgnoreCheckTimeoutError) throw e;
          report(null, `${e.reason}: .gitignore filtering skipped`);
          ignored = new Set();
        }
      }
      return ignored.has(rel);
    },
  };
}

// 고정 커밋을 푼 임시 트리용. 임시 트리는 독립 저장소이므로 부모 git 환경을 항상 끊는다.
// 끊지 않으면 다른 저장소의 추적 목록으로 무시 여부를 판정해 무시 문서가 결과에 나온다.
// 무시 여부를 확인하지 못하면 예외를 던진다. 부르는 쪽은 그 저장소만 결과에서 뺀다.
export function createSnapshotSource(root, { ignoreTimeoutMs } = {}) {
  return createLocalSource(root, { ignoreTimeoutMs, env: withoutGitRepoEnv(), failClosed: true });
}
