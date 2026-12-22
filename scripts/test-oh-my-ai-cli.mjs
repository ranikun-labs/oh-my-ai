#!/usr/bin/env node
// ohmyai / oh-my-ai 파사드 테스트.
// 모든 경로(HOME, XDG, CLAUDE/CODEX/AGENT/LOCAL_BIN, TMPDIR)는 임시 디렉터리 안이다.
// 원격은 로컬 bare 저장소이며 네트워크를 쓰지 않는다. 원본 레포는 읽기만 하고 복사본에서 작업한다.

import { buildPreloadBlock, clipSummary, PRELOAD_BYTE_CAP, PRELOAD_SUMMARY_CHARS } from "./lib/oh-my-ai-context.mjs";
import { coreIdsOf, discoverSkills } from "./lib/skill-discovery.mjs";
import {
  assert, spawnSync, fs, os, path, repoRoot, CORE_SKILLS, root, results, test, sandbox, envFor, cli, hookRun,
  git, copyTree, makeFixture, pushPeerCommit, snapshot, finish,
} from "./lib/oh-my-ai-cli-test-kit.mjs";

test("version: VERSION + git sha, clean then dirty", () => {
  const sb = makeFixture("version");
  for (const args of [["version"], ["--version"]]) {
    const r = cli(sb, args);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /^ohmyai 1\.0\.0 \(git [0-9a-f]+\)\n$/);
  }
  fs.writeFileSync(path.join(sb.clone, "dirty.txt"), "x");
  const dirty = cli(sb, ["version"]);
  assert.match(dirty.stdout, /dirty/);
});

test("RPL-511 status: 통합 브랜치·병합 방식·정책 파일 경로와 출처, config.json 키 3개를 보여 준다", () => {
  const sb = makeFixture("status-rpl511");
  const policyFile = path.join(sb.clone, "config", "review-policy.json");
  const policy = JSON.parse(fs.readFileSync(policyFile, "utf8"));
  policy.integration_branches = { default: ["develop"] };
  policy.merge_methods = { integration: "squash" };
  git(sb.clone, ["push", "-q", "origin", "HEAD:dev"]);
  // 1) 작업 트리에만 있는 수정(PR head 가정)은 신뢰 기준 origin/dev 가 아니므로 무시된다.
  fs.writeFileSync(policyFile, JSON.stringify(policy, null, 2));
  let r = cli(sb, ["status", "--json"]);
  assert.equal(r.status, 0, r.stderr);
  let s = JSON.parse(r.stdout);
  assert.equal(s.branch_policy.trust, "origin/dev");
  assert.deepEqual(s.branch_policy.integration.default, ["dev"], "커밋되지 않은 정책 수정은 적용되지 않는다");
  assert.equal(s.branch_policy.merge_method.value, "rebase");
  // 2) origin/dev 에 올라간 정책은 적용된다. squash 는 넓히지 않고 경고 후 rebase 로 처리한다.
  git(sb.clone, ["add", "-A"]);
  git(sb.clone, ["commit", "-q", "-m", "policy: develop 통합 브랜치, squash 시도"]);
  git(sb.clone, ["push", "-q", "origin", "HEAD:dev"]);
  r = cli(sb, ["status", "--json"]);
  assert.equal(r.status, 0, r.stderr);
  s = JSON.parse(r.stdout);
  assert.deepEqual(s.branch_policy.integration.default, ["develop"]);
  assert.equal(s.branch_policy.integration.source, "policy-file");
  assert.equal(s.branch_policy.merge_method.value, "rebase", "squash 는 rebase 보다 넓어지지 않는다");
  assert.equal(s.branch_policy.merge_method.source, "default");
  assert.ok(s.branch_policy.warnings.some(w => /merge_methods/.test(w)), "squash 지정은 경고해야 한다");
  assert.ok(s.branch_policy.policy_path.endsWith(path.join("config", "review-policy.json")));
  assert.deepEqual(Object.keys(s.config_sources).sort(), ["context.inject", "context.preload", "update.policy"]);
  const text = cli(sb, ["status"]);
  assert.equal(text.status, 0, text.stderr);
  assert.match(text.stdout, /integration\s+default: develop .*\(policy-file\)/);
  assert.match(text.stdout, /merge method\s+rebase \(default\)/);
  assert.match(text.stdout, /WARN\s+merge_methods/);
  assert.match(text.stdout, /review policy\s+\S*config[\\/]review-policy\.json/);
  // MINOR-2: 가장 긴 키(context.inject 14자)와 값 사이에 최소 두 칸이 있어야 한다.
  assert.match(text.stdout, /context\.inject {2,}on \(/);
});

test("status --json: required fields, read-only, drift detection", () => {
  const sb = makeFixture("status");
  const before = fs.readFileSync(path.join(sb.clone, "CLAUDE.md"));
  fs.mkdirSync(sb.claude, { recursive: true });
  const r = cli(sb, ["status", "--json"]);
  assert.equal(r.status, 0, r.stderr);
  const s = JSON.parse(r.stdout);
  for (const key of ["version", "source", "instructions", "execution_mode", "runtimes", "core_skills", "hooks", "entrypoints", "config", "checks", "summary"]) {
    assert.ok(key in s, `missing field ${key}`);
  }
  assert.equal(s.instructions.state, "clean");
  assert.equal(s.execution_mode.value, "patch-with-approval");
  assert.deepEqual(s.approval_level, { value: "report", source: "default" });
  assert.deepEqual(s.run_mode, { value: "goal", source: "default" });
  assert.equal(s.config["update.policy"], "CHECK");
  assert.equal(s.config["context.inject"], "on");
  assert.deepEqual(s.config["context.preload"], []);
  // 기대값은 이 트리의 discovery 결과에서 계산한다 (특정 Skill의 존재/부재를 가정하지 않는다)
  const coreEntries = coreIdsOf(discoverSkills(sb.clone));
  assert.equal(s.core_skills.claude.total, coreEntries.length);
  for (const entry of coreEntries) {
    const item = s.core_skills.claude.items.find(i => i.id === entry.id);
    assert.equal(item.state === "missing-source", !entry.present, `${entry.id}: ${item.state}`);
  }
  assert.equal(s.runtimes.claude.detected, true);
  assert.equal(s.runtimes.codex.detected, false);

  // drift: source 변경 후 생성물은 그대로여야 한다 (status는 쓰지 않는다)
  fs.appendFileSync(path.join(sb.clone, "instructions", "harness.md"), "\n<!-- drift fixture -->\n");
  const d = JSON.parse(cli(sb, ["status", "--json"]).stdout);
  assert.equal(d.instructions.state, "drift");
  assert.ok(d.instructions.files.includes("CLAUDE.md"));
  assert.deepEqual(fs.readFileSync(path.join(sb.clone, "CLAUDE.md")), before);

  const text = cli(sb, ["status"]);
  assert.equal(text.status, 0);
  assert.match(text.stdout, /checks\s+OK \d+ · WARN \d+ · FAIL \d+/);
  assert.match(text.stdout, /ohmyai doctor/);
});

test("status: run mode shown with source, unknown value warns and falls back to step (RPL-349)", () => {
  const sb = makeFixture("run-mode");
  fs.mkdirSync(sb.claude, { recursive: true });
  const ok = JSON.parse(cli(sb, ["status", "--json"], { HARNESS_RUN_MODE: "step" }).stdout);
  assert.deepEqual(ok.run_mode, { value: "step", source: "env" });
  assert.ok(ok.checks.some((c) => c.level === "OK" && /run_mode=step \(env\)/.test(c.message)), JSON.stringify(ok.checks));
  const bad = cli(sb, ["status", "--json"], { HARNESS_RUN_MODE: "yolo" });
  const b = JSON.parse(bad.stdout);
  assert.deepEqual(b.run_mode, { value: "step", source: "env", invalid: "yolo" });
  assert.ok(b.checks.some((c) => c.level === "WARN" && /알 수 없는 진행 방식: yolo/.test(c.message)), JSON.stringify(b.checks));
  const text = cli(sb, ["status"], { HARNESS_RUN_MODE: "yolo" });
  assert.match(text.stdout, /run_mode=step \(env\) \[알 수 없는 값 yolo → step\]/);
});

test("status: preset and the three keys show value and source (env | profile | preset | default) (RPL-350)", () => {
  const sb = makeFixture("preset");
  fs.mkdirSync(sb.claude, { recursive: true });
  const base = JSON.parse(cli(sb, ["status", "--json"]).stdout);
  assert.deepEqual(base.preset, { value: "standard", source: "default" });
  assert.deepEqual(base.execution_mode, { value: "patch-with-approval", source: "default" });
  const p = JSON.parse(cli(sb, ["status", "--json"], { HARNESS_PRESET: "delegate", HARNESS_RUN_MODE: "step" }).stdout);
  assert.deepEqual(p.preset, { value: "delegate", source: "env" });
  assert.deepEqual(p.execution_mode, { value: "auto-apply", source: "preset" });
  assert.deepEqual(p.approval_level, { value: "delegate", source: "preset" });
  assert.deepEqual(p.run_mode, { value: "step", source: "env" });
  assert.ok(p.checks.some((c) => c.level === "OK" && /preset=delegate \(env\)/.test(c.message)), JSON.stringify(p.checks));
  const bad = JSON.parse(cli(sb, ["status", "--json"], { HARNESS_PRESET: "yolo" }).stdout);
  assert.deepEqual(bad.preset, { value: "standard", source: "default", invalid: "yolo" });
  assert.equal(bad.approval_level.value, "report");
  assert.ok(bad.checks.some((c) => c.level === "WARN" && /알 수 없는 기본값 묶음: yolo/.test(c.message)));
  const text = cli(sb, ["status"], { HARNESS_PRESET: "careful" });
  assert.match(text.stdout, /preset=careful \(env\)/);
  assert.match(text.stdout, /approval=careful \(preset\)/);
  assert.match(text.stdout, /run_mode=step \(preset\)/);
});

test("doctor: prints the four keys with current value and source (RPL-350)", () => {
  const sb = makeFixture("doctor-policy");
  fs.mkdirSync(sb.claude, { recursive: true });
  const r = cli(sb, ["doctor"], { HARNESS_PRESET: "careful", HARNESS_RUN_MODE: "goal" });
  assert.match(r.stdout, /=== policy/);
  assert.match(r.stdout, /HARNESS_PRESET=careful \(env\)/);
  assert.match(r.stdout, /HARNESS_EXECUTION_MODE=patch-with-approval \(preset\)/);
  assert.match(r.stdout, /HARNESS_APPROVAL_LEVEL=careful \(preset\)/);
  assert.match(r.stdout, /HARNESS_RUN_MODE=goal \(env\)/);
});

test("RPL-511 doctor: config.json 키 3개를 값과 출처와 함께 보여 준다", () => {
  const sb = makeFixture("doctor-rpl511");
  fs.mkdirSync(sb.claude, { recursive: true });
  const r = cli(sb, ["doctor"]);
  assert.match(r.stdout, /update\.policy\s+CHECK \(default\)/);
  assert.match(r.stdout, /context\.inject\s+on \(default\)/);
  assert.match(r.stdout, /context\.preload\s+0개 \(default\)/);
});

test("RPL-511 doctor: 통합 브랜치·병합 방식·정책 파일 경로 줄을 보여 준다", () => {
  const sb = makeFixture("doctor-rpl511-policy");
  fs.mkdirSync(sb.claude, { recursive: true });
  const r = cli(sb, ["doctor"]);
  assert.match(r.stdout, /integration\s+default: dev\b/);
  assert.match(r.stdout, /merge method\s+rebase \(/);
  assert.match(r.stdout, /review policy\s+\S*config[\\/]review-policy\.json \(기준: /);
});

test("config: set/get/list, validation, file mode 0600, atomic", () => {
  const sb = makeFixture("config");
  assert.equal(cli(sb, ["config", "set", "update.policy", "AUTO"]).status, 0);
  assert.equal(cli(sb, ["config", "get", "update.policy"]).stdout.trim(), '"AUTO"');
  assert.equal(cli(sb, ["config", "set", "context.inject", "off"]).status, 0);
  assert.equal(cli(sb, ["config", "set", "context.preload", "work-start,f1"]).status, 0);
  const list = JSON.parse(cli(sb, ["config", "list", "--json"]).stdout);
  assert.deepEqual(list, { "update.policy": "AUTO", "context.inject": "off", "context.preload": ["work-start", "f1"] });

  const file = path.join(sb.cfg, "oh-my-ai", "config.json");
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(fs.readdirSync(path.dirname(file)).filter(n => n.endsWith(".tmp")), []);

  // invalid values and unknown keys are rejected, file is not changed
  const before = fs.readFileSync(file, "utf8");
  assert.equal(cli(sb, ["config", "set", "update.policy", "SOMETIMES"]).status, 2);
  assert.equal(cli(sb, ["config", "set", "context.inject", "maybe"]).status, 2);
  assert.equal(cli(sb, ["config", "set", "context.preload", "not-a-core-skill"]).status, 2);
  assert.equal(cli(sb, ["config", "set", "unknown.key", "x"]).status, 2);
  assert.equal(cli(sb, ["config", "set", "context.preload", "f1,f1"]).status, 2);
  assert.equal(fs.readFileSync(file, "utf8"), before);

  // corrupt file: reported, never overwritten
  fs.writeFileSync(file, "{not json");
  const bad = cli(sb, ["config", "get", "update.policy"]);
  assert.equal(bad.status, 1);
  assert.equal(fs.readFileSync(file, "utf8"), "{not json");
  fs.writeFileSync(file, JSON.stringify({ update: { policy: "CHECK", extra: 1 } }));
  assert.equal(cli(sb, ["config", "list"]).status, 1);
});

test("update: behind is reported; clean fast-forward applies", () => {
  const sb = makeFixture("update-behind");
  pushPeerCommit(sb, "peer-behind.txt", "x\n");
  const check = cli(sb, ["update"]);
  assert.equal(check.status, 0, check.stderr);
  assert.match(check.stdout, /ahead 0 · behind 1 · dirty no → behind/);
  assert.notEqual(git(sb.clone, ["rev-parse", "HEAD"]), git(sb.clone, ["rev-parse", "origin/master"]));

  const apply = cli(sb, ["update", "--apply"], { CODEX_DIR: sb.codex });
  assert.equal(apply.status, 0, `${apply.stdout}\n${apply.stderr}`);
  assert.equal(git(sb.clone, ["rev-parse", "HEAD"]), git(sb.clone, ["rev-parse", "origin/master"]));
  assert.ok(fs.existsSync(path.join(sb.clone, "peer-behind.txt")));
});

test("update: dirty refuses --apply and keeps HEAD", () => {
  const sb = makeFixture("update-dirty");
  pushPeerCommit(sb, "peer-dirty.txt", "x\n");
  fs.appendFileSync(path.join(sb.clone, "README.md"), "\nlocal edit\n");
  const check = cli(sb, ["update"]);
  assert.match(check.stdout, /dirty yes/);
  const head = git(sb.clone, ["rev-parse", "HEAD"]);
  const apply = cli(sb, ["update", "--apply"]);
  assert.equal(apply.status, 1);
  assert.match(apply.stderr, /dirty/);
  assert.equal(git(sb.clone, ["rev-parse", "HEAD"]), head);
});

test("update: diverged refuses --apply and keeps HEAD", () => {
  const sb = makeFixture("update-diverged");
  pushPeerCommit(sb, "peer-div.txt", "x\n");
  fs.writeFileSync(path.join(sb.clone, "local-div.txt"), "y\n");
  git(sb.clone, ["add", "local-div.txt"]);
  git(sb.clone, ["commit", "-q", "-m", "local"]);
  const check = cli(sb, ["update"]);
  assert.match(check.stdout, /ahead 1 · behind 1 · dirty no → diverged/);
  const head = git(sb.clone, ["rev-parse", "HEAD"]);
  const apply = cli(sb, ["update", "--apply"]);
  assert.equal(apply.status, 1);
  assert.match(apply.stderr, /diverged/);
  assert.equal(git(sb.clone, ["rev-parse", "HEAD"]), head);
});

test("update: unreachable remote fails without changes", () => {
  const sb = makeFixture("update-nofetch");
  git(sb.clone, ["remote", "set-url", "origin", path.join(sb.base, "missing.git")]);
  const r = cli(sb, ["update"]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /fetch failed/);
});

// RPL-612: 기본 기준 ref 는 현재 브랜치의 upstream(origin/dev|main|master)을 따른다. --ref 는 항상 우선.
// 원격에 dev 를 만들고 로컬 dev 를 origin/dev 로 추적하게 한다.
function devFixture(name) {
  const sb = makeFixture(name);
  git(sb.clone, ["push", "-q", "origin", "HEAD:refs/heads/dev"]);
  git(sb.clone, ["fetch", "-q", "origin"]);
  git(sb.clone, ["checkout", "-q", "-B", "dev", "--track", "origin/dev"]);
  return sb;
}

function pushPeerToBranch(sb, branch, file, text) {
  const peer = path.join(sb.base, `peer-${Math.random().toString(36).slice(2)}`);
  spawnSync("git", ["clone", "-q", "-b", branch, sb.remote, peer], { encoding: "utf8" });
  fs.writeFileSync(path.join(peer, file), text);
  git(peer, ["add", file]);
  git(peer, ["commit", "-q", "-m", `peer ${file}`]);
  git(peer, ["push", "-q", "origin", `HEAD:${branch}`]);
}

test("RPL-612 update: dev upstream 이면 origin/dev 와 비교하고 clean fast-forward 로 dev 를 따른다", () => {
  const sb = devFixture("update-dev-upstream");
  pushPeerToBranch(sb, "dev", "peer-dev.txt", "x\n");
  const check = cli(sb, ["update"]);
  assert.equal(check.status, 0, check.stderr);
  assert.match(check.stdout, /ref\s+origin\/dev \(fetched from origin\)/);
  assert.match(check.stdout, /basis\s+.*upstream origin\/dev/);
  assert.match(check.stdout, /ahead 0 · behind 1 · dirty no → behind/);
  const apply = cli(sb, ["update", "--apply"], { CODEX_DIR: sb.codex });
  assert.equal(apply.status, 0, `${apply.stdout}\n${apply.stderr}`);
  assert.equal(git(sb.clone, ["rev-parse", "HEAD"]), git(sb.clone, ["rev-parse", "origin/dev"]));
  assert.ok(fs.existsSync(path.join(sb.clone, "peer-dev.txt")));
});

test("RPL-612 update: master upstream 은 기존처럼 origin/master 를 쓴다(근거 줄 포함)", () => {
  const sb = makeFixture("update-master-upstream");
  pushPeerCommit(sb, "peer-m.txt", "x\n");
  const check = cli(sb, ["update"]);
  assert.equal(check.status, 0, check.stderr);
  assert.match(check.stdout, /ref\s+origin\/master/);
  assert.match(check.stdout, /basis\s+.*upstream origin\/master/);
  assert.match(check.stdout, /behind 1 · dirty no → behind/);
});

test("RPL-612 update: detached HEAD 는 origin/master 를 유지하고 이유를 한 줄 출력한다", () => {
  const sb = makeFixture("update-detached");
  git(sb.clone, ["checkout", "-q", "--detach"]);
  const check = cli(sb, ["update"]);
  assert.equal(check.status, 0, check.stderr);
  assert.match(check.stdout, /ref\s+origin\/master/);
  assert.match(check.stdout, /basis\s+.*detached HEAD/);
});

test("RPL-612 update: upstream 없음은 origin/master 를 유지하고 이유를 출력한다", () => {
  const sb = makeFixture("update-no-upstream");
  git(sb.clone, ["branch", "-q", "--unset-upstream"]);
  const check = cli(sb, ["update"]);
  assert.equal(check.status, 0, check.stderr);
  assert.match(check.stdout, /ref\s+origin\/master/);
  assert.match(check.stdout, /basis\s+.*upstream 없음/);
});

test("RPL-612 update: origin 이 아닌 원격 upstream 은 추측하지 않고 origin/master 를 유지한다", () => {
  const sb = devFixture("update-other-remote");
  git(sb.clone, ["remote", "add", "mirror", sb.remote]);
  git(sb.clone, ["fetch", "-q", "mirror"]);
  git(sb.clone, ["branch", "-q", "--set-upstream-to=mirror/dev", "dev"]);
  const check = cli(sb, ["update"]);
  assert.equal(check.status, 0, check.stderr);
  assert.match(check.stdout, /ref\s+origin\/master/);
  assert.match(check.stdout, /basis\s+.*origin이 아닌 원격/);
});

test("RPL-612 update: 로컬 dev 가 origin/master 를 추적하면 dev 기준으로 고르지 않는다(이름 불일치)", () => {
  const sb = devFixture("update-name-mismatch");
  git(sb.clone, ["branch", "-q", "--set-upstream-to=origin/master", "dev"]);
  const check = cli(sb, ["update"]);
  assert.equal(check.status, 0, check.stderr);
  assert.match(check.stdout, /ref\s+origin\/master/);
  assert.match(check.stdout, /basis\s+.*이름이 다름/);
});

test("RPL-612 update: --ref 는 upstream 보다 우선한다", () => {
  const sb = devFixture("update-ref-priority");
  const check = cli(sb, ["update", "--ref", "origin/master"]);
  assert.equal(check.status, 0, check.stderr);
  assert.match(check.stdout, /ref\s+origin\/master/);
  assert.match(check.stdout, /basis\s+--ref 명시값/);
});

test("RPL-612 update: 기능 브랜치 upstream 은 origin/master 로 비교하고 --apply 는 기존 가드로 거부된다", () => {
  const sb = makeFixture("update-feature-upstream");
  git(sb.clone, ["checkout", "-q", "-b", "feature/y"]);
  git(sb.clone, ["push", "-q", "-u", "origin", "feature/y"]);
  const head = git(sb.clone, ["rev-parse", "HEAD"]);
  const check = cli(sb, ["update"]);
  assert.equal(check.status, 0, check.stderr);
  assert.match(check.stdout, /ref\s+origin\/master/);
  assert.match(check.stdout, /basis\s+.*기능 브랜치/);
  const apply = cli(sb, ["update", "--apply"]);
  assert.equal(apply.status, 1);
  assert.match(apply.stderr, /non-default branch "feature\/y"/);
  assert.equal(git(sb.clone, ["rev-parse", "HEAD"]), head);
});

test("RPL-612 update --apply: dev upstream 이어도 dirty 트리는 거부하고 HEAD 를 보존한다", () => {
  const sb = devFixture("update-dev-dirty");
  pushPeerToBranch(sb, "dev", "peer-dev-dirty.txt", "x\n");
  fs.appendFileSync(path.join(sb.clone, "README.md"), "\nlocal edit\n");
  const head = git(sb.clone, ["rev-parse", "HEAD"]);
  const apply = cli(sb, ["update", "--apply"]);
  assert.equal(apply.status, 1);
  assert.match(apply.stderr, /dirty/);
  assert.equal(git(sb.clone, ["rev-parse", "HEAD"]), head);
});

test("RPL-612 update --apply: dev upstream 과 갈라지면(비 fast-forward) 거부하고 HEAD 를 보존한다", () => {
  const sb = devFixture("update-dev-diverged");
  pushPeerToBranch(sb, "dev", "peer-dev-div.txt", "x\n");
  fs.writeFileSync(path.join(sb.clone, "local-dev-div.txt"), "y\n");
  git(sb.clone, ["add", "local-dev-div.txt"]);
  git(sb.clone, ["commit", "-q", "-m", "local dev"]);
  const head = git(sb.clone, ["rev-parse", "HEAD"]);
  const apply = cli(sb, ["update", "--apply"]);
  assert.equal(apply.status, 1);
  assert.match(apply.stderr, /diverged/);
  assert.equal(git(sb.clone, ["rev-parse", "HEAD"]), head);
});

test("install: default is dry-run and changes nothing", () => {
  const sb = makeFixture("install-dry");
  const before = snapshot(sb.home);
  const r = cli(sb, ["install"]);
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
  assert.match(r.stdout, /dry-run/);
  assert.deepEqual(snapshot(sb.home), before);
});

test("install --apply: creates both ohmyai and oh-my-ai links, and a rerun keeps them", () => {
  const sb = makeFixture("install-apply");
  const first = cli(sb, ["install", "--apply"]);
  assert.match(first.stdout, /linked: ohmyai|ok: ohmyai/);
  for (const name of ["ohmyai", "oh-my-ai"]) {
    const p = path.join(sb.bin, name);
    assert.ok(fs.lstatSync(p).isSymbolicLink(), `${name} is not a symlink`);
    assert.equal(fs.realpathSync(p), fs.realpathSync(path.join(sb.clone, "scripts", "oh-my-ai.mjs")));
  }
  // 기존 사용자 파일은 덮어쓰지 않는다
  const userFile = path.join(sb.bin, "ohmyai");
  fs.rmSync(userFile);
  fs.writeFileSync(userFile, "user file\n");
  cli(sb, ["install", "--apply"]);
  assert.equal(fs.readFileSync(userFile, "utf8"), "user file\n");
});

test("doctor: delegates to setup.sh, prints fix hints for dangling links, strict fails", () => {
  const sb = makeFixture("doctor");
  fs.mkdirSync(sb.bin, { recursive: true });
  fs.symlinkSync(path.join(sb.base, "gone", "oh-my-ai.mjs"), path.join(sb.bin, "oh-my-ai"));
  const r = cli(sb, ["doctor"]);
  assert.match(r.stdout, /=== oh-my-ai doctor \(read-only\) ===/);
  assert.match(r.stdout, /=== how to fix ===/);
  assert.match(r.stdout, /dangling/);
  const strict = cli(sb, ["doctor", "--strict"]);
  assert.notEqual(strict.status, 0);
});

test("skills: tiers, provenance, explicit-only, exposure", () => {
  const sb = makeFixture("skills");
  const r = cli(sb, ["skills", "--json"]);
  assert.equal(r.status, 0, r.stderr);
  const rows = JSON.parse(r.stdout);
  const byId = Object.fromEntries(rows.map(x => [x.id, x]));
  assert.equal(byId["work-start"].tier, "core");
  assert.equal(byId["work-start"].explicit_only, true);
  assert.equal(byId["work-start"].provenance, "born-here");
  assert.equal(byId["senior"].exposure.claude, "absent");
  const batchPresent = coreIdsOf(discoverSkills(sb.clone)).find(e => e.id === "batch-report").present;
  assert.equal(byId["batch-report"].exposure.claude, batchPresent ? "absent" : "missing-source");
  assert.equal(byId["golang-grpc"].tier, "library");
  const core = JSON.parse(cli(sb, ["skills", "--core", "--json"]).stdout);
  assert.ok(core.every(x => x.tier === "core"));
  const lib = JSON.parse(cli(sb, ["skills", "--library", "--json"]).stdout);
  assert.ok(lib.every(x => x.tier === "library"));
  assert.equal(cli(sb, ["skills", "--bogus"]).status, 2);
});

test("help and --help are identical and name ohmyai as primary", () => {
  const sb = makeFixture("help");
  const a = cli(sb, ["help"]);
  const b = cli(sb, ["--help"]);
  assert.equal(a.status, 0);
  assert.equal(a.stdout, b.stdout);
  assert.match(a.stdout, /usage: ohmyai/);
  assert.match(a.stdout, /oh-my-ai.*alias/);
});

test("internal subcommands stay compatible (smoke)", () => {
  const sb = makeFixture("internal");
  const hook = cli(sb, ["hook", "claude", "Unknown"]);
  assert.equal(hook.status, 0);
  assert.equal(hook.stdout, "");
  const ws = cli(sb, ["work-start"]);
  assert.equal(ws.status, 2);
  assert.match(ws.stderr, /^usage: oh-my-ai work-start -- <task>\n$/);
  const jt = cli(sb, ["jira-ticket"]);
  assert.equal(jt.status, 2);
  assert.match(jt.stderr, /^usage: oh-my-ai jira-ticket --json/);
  const ctx = cli(sb, ["context-checkpoint", "status", "--json"]);
  assert.doesNotThrow(() => JSON.parse(ctx.stdout));
  const unknown = cli(sb, ["no-such-command"]);
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /unknown command: no-such-command/);
});


test("context.inject=off: advisory hints and backlog skipped, Jira-first kept", () => {
  const sb = makeFixture("inject-off");
  fs.mkdirSync(path.join(sb.clone, ".oh-my-ai"), { recursive: true });
  fs.writeFileSync(path.join(sb.clone, ".oh-my-ai", "jira-tracking.enabled"), ""); // RPL-166: Jira-first hint needs an opted-in repo
  fs.writeFileSync(path.join(sb.clone, "automation-backlog.md"), "BACKLOG-MARKER\n");
  const stdin = JSON.stringify({
    prompt: "이 기능 Jira 티켓 확인하고 구현해줘. 매번 같은 수동 작업이라 자동화하고 싶어",
    session_id: "s-inject",
  });
  const on = hookRun(sb, "claude", "UserPromptSubmit", stdin);
  assert.equal(on.status, 0, on.stderr);
  const onCtx = JSON.parse(on.stdout).hookSpecificOutput.additionalContext;
  assert.match(onCtx, /Toil signal/);
  assert.match(onCtx, /Skill routing candidates/);
  assert.match(onCtx, /Jira-first/);

  assert.equal(cli(sb, ["config", "set", "context.inject", "off"]).status, 0);
  const off = hookRun(sb, "claude", "UserPromptSubmit", stdin);
  assert.equal(off.status, 0, off.stderr);
  const offCtx = JSON.parse(off.stdout).hookSpecificOutput.additionalContext;
  assert.match(offCtx, /Jira-first/, "Jira-first hint must stay on");
  assert.doesNotMatch(offCtx, /Toil signal|Skill routing candidates|Project context signal/);

  const start = hookRun(sb, "claude", "SessionStart", "{}");
  assert.equal(start.status, 0);
  assert.doesNotMatch(start.stdout, /BACKLOG-MARKER/);

  assert.equal(cli(sb, ["config", "set", "context.inject", "on"]).status, 0);
  assert.match(hookRun(sb, "claude", "SessionStart", "{}").stdout, /BACKLOG-MARKER/);
});

test("context.preload: id and summary only, no per-line path, within the 2048-byte cap", () => {
  const sb = makeFixture("preload");
  const ids = ["work-start", "f1", "senior", "project-context", "handoff-prompt", "git-work-preflight",
    "execution-recovery", "dev-main-flow", "adaptive-goal-closure", "engineering-communication-ko", "batch-report"];
  assert.equal(cli(sb, ["config", "set", "context.preload", ids.join(",")]).status, 0);
  const r = hookRun(sb, "claude", "SessionStart", "{}");
  assert.equal(r.status, 0, r.stderr);
  const ctx = JSON.parse(r.stdout).hookSpecificOutput.additionalContext;
  const start = ctx.indexOf("[HARNESS:preload]");
  assert.ok(start >= 0, "preload block missing");
  const block = ctx.slice(start);
  assert.ok(Buffer.byteLength(block, "utf8") <= 2048, `preload is ${Buffer.byteLength(block, "utf8")} bytes`);
  assert.match(block, /^- work-start — .+$/m);
  const batchPresent = coreIdsOf(discoverSkills(sb.clone)).find(e => e.id === "batch-report").present;
  if (batchPresent) assert.match(block, /^- batch-report — .+$/m);
  else assert.match(block, /^- batch-report — \(missing source; not preloaded\)$/m);
  assert.doesNotMatch(block, /skills\//, "per-line paths must not be injected");
  assert.doesNotMatch(block, /^## /m, "full skill body must not be injected");
  assert.doesNotMatch(block, /^---$/m, "frontmatter must not be injected");
});

test("context.preload: no skill dropped when the cap allows, omissions reported exactly when not", () => {
  const ids = [...CORE_SKILLS];
  const full = buildPreloadBlock(repoRoot, ids);
  assert.ok(full.bytes <= PRELOAD_BYTE_CAP, `full bytes=${full.bytes}`);
  assert.deepEqual(full.omitted, []);
  assert.deepEqual(full.included, ids);
  assert.deepEqual(buildPreloadBlock(repoRoot, ids, full.bytes).omitted, [], "cap == full size must drop nothing");

  const tightCap = Math.floor(full.bytes / 2);
  const tight = buildPreloadBlock(repoRoot, ids, tightCap);
  assert.ok(tight.bytes <= tightCap, `tight bytes=${tight.bytes} cap=${tightCap}`);
  assert.ok(tight.omitted.length > 0, "half cap must omit something");
  assert.equal(tight.included.length + tight.omitted.length, ids.length);
  assert.match(tight.text, new RegExp(`\\+${tight.omitted.length} more not shown`));
  for (const id of tight.included) assert.ok(tight.text.includes(`\n- ${id} — `), `${id} missing from block`);
});

test("context.preload: long summary is clipped with an ellipsis and the skill is kept", () => {
  const fx = fs.mkdtempSync(path.join(root, "preload-clip-"));
  const dir = path.join(fx, "skills", "work-start");
  fs.mkdirSync(dir, { recursive: true });
  const longSummary = "가".repeat(150);
  fs.writeFileSync(path.join(dir, "SKILL.md"),
    `---\nname: work-start\ndescription: test\nmetadata:\n  summary: ${longSummary}\n---\n\n# body\n`);
  const r = buildPreloadBlock(fx, ["work-start"]);
  const line = r.text.split("\n").find(l => l.startsWith("- work-start — "));
  assert.ok(line, r.text);
  const shown = line.slice("- work-start — ".length);
  assert.equal(Array.from(shown).length, PRELOAD_SUMMARY_CHARS);
  assert.ok(shown.endsWith("…"), shown);
  assert.deepEqual(r.included, ["work-start"]);
  assert.deepEqual(r.omitted, []);
});

test("config read failure: defaults stay on, hook exits 0, SessionStart warns once", () => {
  const sb = makeFixture("config-broken");
  fs.mkdirSync(path.join(sb.clone, ".oh-my-ai"), { recursive: true });
  fs.writeFileSync(path.join(sb.clone, ".oh-my-ai", "jira-tracking.enabled"), ""); // RPL-166: Jira-first hint needs an opted-in repo
  fs.mkdirSync(path.join(sb.cfg, "oh-my-ai"), { recursive: true });
  const file = path.join(sb.cfg, "oh-my-ai", "config.json");
  fs.writeFileSync(file, "{not json");
  const up = hookRun(sb, "claude", "UserPromptSubmit", JSON.stringify({ prompt: "이 기능 Jira 티켓 확인하고 구현해줘", session_id: "s-b" }));
  assert.equal(up.status, 0, up.stderr);
  assert.match(JSON.parse(up.stdout).hookSpecificOutput.additionalContext, /Jira-first/);
  const ss = hookRun(sb, "claude", "SessionStart", "{}");
  assert.equal(ss.status, 0, ss.stderr);
  assert.match(JSON.parse(ss.stdout).systemMessage, /기본값/);
  assert.equal(fs.readFileSync(file, "utf8"), "{not json", "broken config must not be overwritten");
  assert.equal(cli(sb, ["status"]).status, 0);
});

test("status: update.policy=AUTO shown as stored, auto-run NOT IMPLEMENTED", () => {
  const sb = makeFixture("status-auto");
  assert.equal(cli(sb, ["config", "set", "update.policy", "AUTO"]).status, 0);
  const text = cli(sb, ["status"]).stdout;
  assert.match(text, /update\.policy\s+AUTO → stored; auto-run NOT IMPLEMENTED \(behaves as CHECK\)/);
  const j = JSON.parse(cli(sb, ["status", "--json"]).stdout);
  assert.equal(j.honesty.settings["update.policy"].setting, "AUTO");
  assert.match(j.honesty.settings["update.policy"].effective, /NOT IMPLEMENTED/);
  assert.equal(j.honesty.discovery.native_discovery, "NOT_VERIFIED (requires runtime E2E)");
  assert.equal(j.honesty.guards.git_identity_guard, "not installed");
});

test("status: context.inject is effective only when the installed hook points to this source", () => {
  const sb = makeFixture("status-effective");
  assert.match(cli(sb, ["status"]).stdout, /context\.inject\s+on → not effective: hooks not installed\/other source/);

  // 이 소스를 가리키는 설치: 훅 설정 + 진입점 링크
  fs.mkdirSync(sb.claude, { recursive: true });
  fs.copyFileSync(path.join(sb.clone, "claude", "settings.json"), path.join(sb.claude, "settings.json"));
  fs.mkdirSync(sb.bin, { recursive: true });
  fs.symlinkSync(path.join(sb.clone, "scripts", "oh-my-ai.mjs"), path.join(sb.bin, "oh-my-ai"));
  const mine = cli(sb, ["status"]).stdout;
  assert.match(mine, /context\.inject\s+on → effective: hook reads config \(v1\.0\.0 @ [0-9a-f]+\)/);

  // 다른 소스를 가리키는 설치는 effective로 보지 않는다
  const other = path.join(sb.base, "other-source");
  fs.mkdirSync(path.join(other, "scripts"), { recursive: true });
  fs.writeFileSync(path.join(other, "scripts", "oh-my-ai.mjs"), "// other\n");
  fs.rmSync(path.join(sb.bin, "oh-my-ai"));
  fs.symlinkSync(path.join(other, "scripts", "oh-my-ai.mjs"), path.join(sb.bin, "oh-my-ai"));
  const theirs = cli(sb, ["status"]).stdout;
  assert.match(theirs, /context\.inject\s+on → not effective: hooks point to other source/);
  assert.doesNotMatch(theirs, /effective: hook reads config/);
});

test("update --apply: refuses on a non-default branch unless --ref names it", () => {
  const sb = makeFixture("update-branch");
  git(sb.clone, ["checkout", "-q", "-b", "feature/x"]);
  git(sb.clone, ["push", "-q", "origin", "feature/x"]);
  const head = git(sb.clone, ["rev-parse", "HEAD"]);
  const refused = cli(sb, ["update", "--apply"]);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /non-default branch "feature\/x"/);
  assert.equal(git(sb.clone, ["rev-parse", "HEAD"]), head);
  const wrongRef = cli(sb, ["update", "--apply", "--ref", "origin/master"]);
  assert.equal(wrongRef.status, 1);
  assert.match(wrongRef.stderr, /non-default branch/);
  const matched = cli(sb, ["update", "--apply", "--ref", "origin/feature/x"], { CODEX_DIR: sb.codex });
  assert.equal(matched.status, 0, `${matched.stdout}\n${matched.stderr}`);
  assert.match(matched.stdout, /nothing to fast-forward/);
});

test("update --apply: refuses while another worktree has uncommitted changes; --force-worktrees overrides", () => {
  const sb = makeFixture("update-worktree");
  pushPeerCommit(sb, "peer-wt.txt", "x\n");
  const wt = path.join(sb.base, "writer-wt");
  git(sb.clone, ["worktree", "add", "-q", "-b", "writer", wt]);
  fs.writeFileSync(path.join(wt, "wip.txt"), "in progress\n");
  const head = git(sb.clone, ["rev-parse", "HEAD"]);

  const check = cli(sb, ["update"]);
  assert.equal(check.status, 0, check.stderr);
  assert.match(check.stdout, /1 other worktree\(s\) have uncommitted changes/);

  const refused = cli(sb, ["update", "--apply"], { CODEX_DIR: sb.codex });
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /uncommitted changes/);
  assert.match(refused.stderr, /writer-wt/);
  assert.equal(git(sb.clone, ["rev-parse", "HEAD"]), head);

  const forced = cli(sb, ["update", "--apply", "--force-worktrees"], { CODEX_DIR: sb.codex });
  assert.equal(forced.status, 0, `${forced.stdout}\n${forced.stderr}`);
  assert.match(forced.stdout, /warning: --force-worktrees set/);
  assert.equal(git(sb.clone, ["rev-parse", "HEAD"]), git(sb.clone, ["rev-parse", "origin/master"]));
});

test("RPL-612 update: main upstream 은 origin/main 을 따른다(근거 줄 포함)", () => {
  const sb = makeFixture("update-main-upstream");
  git(sb.clone, ["push", "-q", "origin", "HEAD:refs/heads/main"]);
  git(sb.clone, ["fetch", "-q", "origin"]);
  git(sb.clone, ["checkout", "-q", "-B", "main", "--track", "origin/main"]);
  pushPeerToBranch(sb, "main", "peer-main.txt", "x\n");
  const check = cli(sb, ["update"]);
  assert.equal(check.status, 0, check.stderr);
  assert.match(check.stdout, /ref\s+origin\/main \(fetched from origin\)/);
  assert.match(check.stdout, /basis\s+.*upstream origin\/main/);
  assert.match(check.stdout, /ahead 0 · behind 1 · dirty no → behind/);
});

// RPL-612 후속: 원격에서 기준 브랜치가 삭제돼도 로컬 추적 ref(옛 기록)는 남는다. 그것으로 "최신"이라 말하지 않는다.
test("RPL-612 후속 update: 원격에서 기준 브랜치가 삭제되면 확인 불가로 끝내고 아무것도 옮기지 않는다", () => {
  const sb = devFixture("update-remote-deleted");
  git(sb.clone, ["--git-dir", sb.remote, "update-ref", "-d", "refs/heads/dev"]);
  const head = git(sb.clone, ["rev-parse", "HEAD"]);
  const check = cli(sb, ["update"]);
  assert.equal(check.status, 1, `${check.stdout}\n${check.stderr}`);
  assert.match(check.stderr, /확인 불가/);
  assert.match(check.stderr, /브랜치 dev/);
  assert.doesNotMatch(check.stdout, /up-to-date|최신/);
  const apply = cli(sb, ["update", "--apply"], { CODEX_DIR: sb.codex });
  assert.equal(apply.status, 1);
  assert.equal(git(sb.clone, ["rev-parse", "HEAD"]), head);
});

test("RPL-612 후속 update: 기준 확인은 전체 --prune 을 쓰지 않아 다른 원격 추적 ref 를 지우지 않는다", () => {
  const sb = devFixture("update-no-prune");
  git(sb.clone, ["push", "-q", "origin", "HEAD:refs/heads/side"]);
  git(sb.clone, ["fetch", "-q", "origin"]);
  git(sb.clone, ["--git-dir", sb.remote, "update-ref", "-d", "refs/heads/side"]);
  const check = cli(sb, ["update"]);
  assert.equal(check.status, 0, check.stderr);
  assert.equal(git(sb.clone, ["rev-parse", "--verify", "--quiet", "refs/remotes/origin/side"]).length > 0, true, "옛 추적 ref 는 사용자 환경이므로 남아 있어야 한다");
});

test("RPL-612 후속 update: --ref SHA 는 원격 브랜치 존재 확인 없이 기존대로 동작한다", () => {
  const sb = devFixture("update-ref-sha");
  const sha = git(sb.clone, ["rev-parse", "origin/master"]);
  const r = cli(sb, ["update", "--ref", sha]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, new RegExp(`ref\\s+${sha} \\(fetched from origin\\)`));
});

// RPL-150: Windows Native에서 install·doctor·update --apply는 UNSUPPORTED로 종료 1이며(docs/harness/cli.md 플랫폼 절),
// 임시 HOME 안에 아무 파일도 만들지 않아야 한다. process.platform 덮어쓰기는 자식 프로세스에만 건다(실제 설치 없음).
const WIN32_PRELOAD = "data:text/javascript,Object.defineProperty(process,'platform',{value:'win32'});";
test("RPL-150 Windows Native: install·doctor·update --apply 는 UNSUPPORTED 로 종료 1, 홈에 아무것도 만들지 않는다", () => {
  const sb = makeFixture("rpl150-win32-unsupported");
  const listHome = () => fs.readdirSync(sb.home, { recursive: true }).sort();
  const before = listHome();
  for (const args of [["install"], ["doctor"], ["update", "--apply"]]) {
    const r = spawnSync(process.execPath, ["--import", WIN32_PRELOAD, path.join(sb.clone, "scripts", "oh-my-ai.mjs"), ...args], {
      cwd: sb.clone, env: envFor(sb), encoding: "utf8",
    });
    assert.equal(r.status, 1, `${args.join(" ")}: 종료 코드는 1이어야 한다\nstdout=${r.stdout}\nstderr=${r.stderr}`);
    assert.match(r.stderr, /UNSUPPORTED/, `${args.join(" ")}: stderr에 UNSUPPORTED가 있어야 한다`);
  }
  assert.deepEqual(listHome(), before, "Windows Native 시도로 홈 디렉터리에 파일이 생기면 안 된다");
});

test("RPL-150 Windows Native: status 는 종료 코드 0, instructions 는 WARN (unsupported) 로 끝난다", () => {
  const sb = makeFixture("rpl150-win32-status");
  const r = spawnSync(process.execPath, ["--import", WIN32_PRELOAD, path.join(sb.clone, "scripts", "oh-my-ai.mjs"), "status"], {
    cwd: sb.clone, env: envFor(sb), encoding: "utf8",
  });
  assert.equal(r.status, 0, `status 종료 코드는 0이어야 한다\nstdout=${r.stdout}\nstderr=${r.stderr}`);
  assert.match(r.stdout, /instructions\s+WARN \(unsupported\)/, `stdout에 instructions WARN (unsupported)가 있어야 한다\n${r.stdout}`);
});

finish("oh-my-ai cli tests (A)");
