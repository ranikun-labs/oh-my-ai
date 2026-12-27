// oh-my-ai 파사드 테스트 공용 픽스처·실행 도우미. test-oh-my-ai-cli*.mjs 가 함께 쓴다.
// 파일을 나눠 러너(run-all-tests)의 파일별 300초 제한에 여유를 준다(RPL-214 CI timeout 대응).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { coreIdsOf, discoverSkills } from "./skill-discovery.mjs";

export { assert, spawnSync, fs, os, path };
export const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
export const CORE_SKILLS = coreIdsOf(discoverSkills(repoRoot)).map(entry => entry.id);
// realpath 로 정규화: macOS 는 os.tmpdir() 이 /var/... 이고 실제 경로는 /private/var/... 라서, 테스트 기대값(논리 경로)과
// CLI 출력(realpath 기반 REPO)이 어긋난다. 루트를 실경로로 고정해 두 쪽이 같은 문자열을 쓰게 한다.
export const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ohmyai-cli-test-")));
export const results = [];

const GIT_ID = ["-c", "user.name=ohmyai-test", "-c", "user.email=ohmyai-test@example.invalid"];

export function sandbox(name) {
  const base = path.join(root, name);
  const dirs = {
    base,
    home: path.join(base, "home"),
    cfg: path.join(base, "cfg"),
    claude: path.join(base, "home", ".claude"),
    codex: path.join(base, "home", ".codex"),
    agents: path.join(base, "home", ".agents"),
    bin: path.join(base, "home", ".local", "bin"),
    tmp: path.join(base, "tmp"),
    clone: path.join(base, "clone"),
    remote: path.join(base, "remote.git"),
  };
  for (const d of [dirs.home, dirs.tmp]) fs.mkdirSync(d, { recursive: true });
  return dirs;
}

export function envFor(sb, extra = {}) {
  const env = {
    PATH: process.env.PATH,
    HOME: sb.home,
    TMPDIR: sb.tmp,
    XDG_CONFIG_HOME: sb.cfg,
    CLAUDE_DIR: sb.claude,
    CODEX_DIR: sb.codex,
    AGENT_DIR: sb.agents,
    LOCAL_BIN: sb.bin,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
  };
  for (const [k, v] of Object.entries(extra)) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
  return env;
}

export function cli(sb, args, extraEnv = {}, { cwd } = {}) {
  return spawnSync(process.execPath, [path.join(sb.clone, "scripts", "oh-my-ai.mjs"), ...args], {
    cwd: cwd ?? sb.clone,
    env: envFor(sb, extraEnv),
    encoding: "utf8",
  });
}

// 훅 실행: stdin 을 넘기고 같은 임시 HOME/XDG 환경에서 실제 진입점을 돌린다.
export function hookRun(sb, runtime, event, stdin = "", extraEnv = {}) {
  return spawnSync(process.execPath, [path.join(sb.clone, "scripts", "oh-my-ai.mjs"), "hook", runtime, event], {
    cwd: sb.clone,
    env: envFor(sb, extraEnv),
    input: stdin,
    encoding: "utf8",
  });
}

export function git(cwd, args) {
  const r = spawnSync("git", [...GIT_ID, ...args], { cwd, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
  return r.stdout.trim();
}

// server/node_modules 는 CI 러너가 설치한 의존성이라 fixture마다 복사하면 시간 초과가 난다(RPL-604).
// 하위 node_modules 를 모두 빼지 않는다. .github/ci/yaml/node_modules 는 다른 테스트가 쓴다.
export function copyTree(src, dest) {
  fs.cpSync(src, dest, {
    recursive: true,
    verbatimSymlinks: true,
    filter: src2 => {
      const rel = path.relative(src, src2);
      return !/^(\.git|node_modules|\.oh-my-ai|profiles\/local|server\/node_modules)(\/|$)/.test(rel);
    },
  });
}

// 복사본 + 로컬 bare 원격. 원격 master 에 초기 커밋이 있고 clone 은 그와 같다.
export function makeFixture(name) {
  const sb = sandbox(name);
  copyTree(repoRoot, sb.clone);
  git(sb.clone, ["init", "-q", "-b", "master"]);
  git(sb.clone, ["add", "-A"]);
  git(sb.clone, ["commit", "-q", "-m", "fixture base"]);
  spawnSync("git", ["clone", "-q", "--bare", sb.clone, sb.remote], { encoding: "utf8" });
  git(sb.clone, ["remote", "add", "origin", sb.remote]);
  git(sb.clone, ["fetch", "-q", "origin"]);
  git(sb.clone, ["branch", "-q", "--set-upstream-to=origin/master", "master"]);
  return sb;
}

export function pushPeerCommit(sb, file, text) {
  const peer = path.join(sb.base, `peer-${Math.random().toString(36).slice(2)}`);
  spawnSync("git", ["clone", "-q", sb.remote, peer], { encoding: "utf8" });
  fs.mkdirSync(path.dirname(path.join(peer, file)), { recursive: true });
  fs.writeFileSync(path.join(peer, file), text);
  git(peer, ["add", file]);
  git(peer, ["commit", "-q", "-m", `peer ${file}`]);
  git(peer, ["push", "-q", "origin", "HEAD:master"]);
}

export function snapshot(dir) {
  const out = [];
  const walk = d => {
    if (!fs.existsSync(d)) return;
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      out.push(`${p}|${e.isSymbolicLink() ? "link" : e.isDirectory() ? "dir" : "file"}`);
      if (e.isDirectory() && !e.isSymbolicLink()) walk(p);
    }
  };
  walk(dir);
  return out.sort();
}

export function coreOf(dir) {
  return coreIdsOf(discoverSkills(dir)).filter(e => e.present).map(e => e.skill);
}

export function assertLinkedTo(linkPath, sourceDir) {
  assert.ok(fs.lstatSync(linkPath).isSymbolicLink(), `${linkPath} is not a symlink`);
  assert.equal(fs.realpathSync(linkPath), fs.realpathSync(sourceDir));
}

export function test(name, fn) {
  try {
    fn();
    results.push({ name, ok: true });
  } catch (error) {
    results.push({ name, ok: false, error });
  }
}


export function finish(label) {
  let failed = 0;
  for (const r of results) {
    if (r.ok) console.log(`PASS ${r.name}`);
    else {
      failed += 1;
      console.log(`FAIL ${r.name}\n  ${r.error.message.split("\n").slice(0, 8).join("\n  ")}`);
    }
  }
  fs.rmSync(root, { recursive: true, force: true });
  console.log(`\n${label}: ${results.length - failed} passed, ${failed} failed`);
  process.exitCode = failed === 0 ? 0 : 1;
}
