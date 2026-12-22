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


test("doctor: prints bootstrap hint when ohmyai entrypoints are absent", () => {
  const sb = makeFixture("doctor-bootstrap");
  const r = cli(sb, ["doctor"]);
  assert.match(r.stdout, /=== bootstrap/);
  assert.match(r.stdout, /\.\/setup\.sh --install-shared --dry-run/);
  assert.match(r.stdout, /Windows Native/);
});

// RPL-214: CLI 부재 시 훅 래퍼는 무음 no-op 이므로 "안전 훅 미보장"으로 경고하고, strict 에서는 실패로 본다.
test("doctor: CLI absent -> safe hooks NOT guaranteed warning; strict fails with safe-hook reason", () => {
  const sb = makeFixture("doctor-safe-hook-absent");
  const r = cli(sb, ["doctor"]);
  assert.match(r.stdout, /=== 안전 훅 보장/);
  assert.match(r.stdout, /claude 안전 훅 미보장/);
  assert.match(r.stdout, /WARN CLI\(oh-my-ai\) absent: 훅 래퍼가 무음 no-op/);
  assert.match(r.stdout, /codex 안전 훅 +미보장/);
  assert.match(r.stdout, /PreToolUse·Stop 가드가 없습니다/);
  assert.doesNotMatch(r.stdout, /safe-hook CLI not ready/);
  const strict = cli(sb, ["doctor", "--strict"]);
  assert.match(strict.stdout, /safe-hook CLI not ready/);
  assert.notEqual(strict.status, 0);
});

// RPL-214 MINOR-1: 링크는 있지만 실행 비트가 없으면 훅 래퍼([ -x ])는 CLI를 부르지 않는다. 미보장으로 나와야 한다.
test("doctor: CLI link present but not executable -> safe hooks NOT guaranteed", () => {
  const sb = makeFixture("doctor-safe-hook-noexec");
  fs.mkdirSync(sb.bin, { recursive: true });
  fs.symlinkSync(path.join(sb.clone, "scripts", "oh-my-ai.mjs"), path.join(sb.bin, "oh-my-ai"));
  fs.chmodSync(path.join(sb.clone, "scripts", "oh-my-ai.mjs"), 0o644);
  const r = cli(sb, ["doctor"]);
  assert.match(r.stdout, /oh-my-ai CLI +not-executable/);
  assert.match(r.stdout, /claude 안전 훅 미보장/);
  assert.match(r.stdout, /WARN CLI\(oh-my-ai\) not-executable/);
  assert.doesNotMatch(r.stdout, /oh-my-ai CLI +ready/);
  const strict = cli(sb, ["doctor", "--strict"]);
  assert.match(strict.stdout, /safe-hook CLI not ready/);
  assert.equal(strict.status, 1, `strict exit must be 1 for not-executable CLI:\n${strict.stdout}\n${strict.stderr}`);
});

test("doctor: CLI present -> CLI ready line, no safe-hook CLI failure in strict", () => {
  const sb = makeFixture("doctor-safe-hook-ready");
  fs.mkdirSync(sb.bin, { recursive: true });
  fs.symlinkSync(path.join(sb.clone, "scripts", "oh-my-ai.mjs"), path.join(sb.bin, "oh-my-ai"));
  const r = cli(sb, ["doctor"]);
  assert.match(r.stdout, /oh-my-ai CLI +ready/);
  assert.doesNotMatch(r.stdout, /WARN CLI\(oh-my-ai\)/);
  const strict = cli(sb, ["doctor", "--strict"]);
  assert.doesNotMatch(strict.stdout, /safe-hook CLI not ready/);
});

// RPL-214 (#444 후속, MAJOR 거짓 성공): 훅 래퍼는 LOCAL_BIN을 보지 않고 $HOME/.local/bin/oh-my-ai 를 하드코딩해 부른다.
// LOCAL_BIN 에만 CLI가 있으면 훅은 무음 no-op 인데 doctor 가 "보장됨"으로 말하면 안 된다.
test("doctor: LOCAL_BIN differs from hook wrapper path -> safe hooks NOT guaranteed (no false success)", () => {
  const sb = makeFixture("doctor-safe-hook-localbin-mismatch");
  const customBin = path.join(sb.base, "custom-bin");
  fs.mkdirSync(customBin, { recursive: true });
  fs.symlinkSync(path.join(sb.clone, "scripts", "oh-my-ai.mjs"), path.join(customBin, "oh-my-ai"));
  fs.chmodSync(path.join(sb.clone, "scripts", "oh-my-ai.mjs"), 0o755);
  const r = cli(sb, ["doctor"], { LOCAL_BIN: customBin });
  assert.match(r.stdout, /claude 안전 훅 미보장/, r.stdout);
  assert.match(r.stdout, /codex 안전 훅 +미보장/, r.stdout);
  assert.match(r.stdout, /WARN LOCAL_BIN\(.*\)이 훅 래퍼 경로\(.*\.local\/bin\)와 다릅니다/, r.stdout);
  assert.doesNotMatch(r.stdout, /claude 안전 훅 보장됨/);
  // 훅 래퍼가 실제로 보는 경로는 비어 있으므로 CLI 줄도 ready 가 아니어야 한다.
  assert.doesNotMatch(r.stdout, /oh-my-ai CLI +ready/);
  const strict = cli(sb, ["doctor", "--strict"], { LOCAL_BIN: customBin });
  assert.equal(strict.status, 1, `strict must fail when hook wrapper path has no CLI:\n${strict.stdout}`);
});

test("doctor: default LOCAL_BIN equals hook wrapper path -> no mismatch warning", () => {
  const sb = makeFixture("doctor-safe-hook-localbin-default");
  fs.mkdirSync(sb.bin, { recursive: true });
  fs.symlinkSync(path.join(sb.clone, "scripts", "oh-my-ai.mjs"), path.join(sb.bin, "oh-my-ai"));
  const r = cli(sb, ["doctor"]);
  assert.match(r.stdout, /oh-my-ai CLI +ready/);
  assert.doesNotMatch(r.stdout, /훅 래퍼 경로\(.*\)와 다릅니다/);
});

function coreOf(dir) {
  return coreIdsOf(discoverSkills(dir)).filter(e => e.present).map(e => e.skill);
}

function assertLinkedTo(linkPath, sourceDir) {
  assert.ok(fs.lstatSync(linkPath).isSymbolicLink(), `${linkPath} is not a symlink`);
  assert.equal(fs.realpathSync(linkPath), fs.realpathSync(sourceDir));
}

test("install --apply: links every Core id into both runtimes; library only with --with", () => {
  const sb = makeFixture("install-core");
  const core = coreOf(sb.clone);
  assert.ok(core.length >= 11);
  const lib = discoverSkills(sb.clone).skills.find(s => s.tier === "library");
  const r = cli(sb, ["install", "--apply"]);
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
  assert.match(r.stdout, /CORE-LINKS: ids=\d+ linked=\d+/);
  for (const s of core) {
    assertLinkedTo(path.join(sb.claude, "skills", s.name), s.dir);
    if (codexPolicyGapOf(s.dir)) {
      // Codex 정책 공백: 명시 전용 Skill 을 암묵 호출 가능하게 링크하지 않는다 (skip 사유 출력).
      assert.equal(fs.existsSync(path.join(sb.agents, "skills", s.name)), false, `${s.name} must not be linked into Codex`);
      assert.match(r.stdout, new RegExp(`skip: Codex ${s.name} not linked`));
    } else {
      assertLinkedTo(path.join(sb.agents, "skills", s.name), s.dir);
    }
  }
  assert.equal(fs.existsSync(path.join(sb.claude, "skills", lib.name)), false, "library linked by default");

  const opt = cli(sb, ["install", "--apply", "--with", lib.name]);
  assert.equal(opt.status, 0, `${opt.stdout}\n${opt.stderr}`);
  assertLinkedTo(path.join(sb.claude, "skills", lib.name), lib.dir);
  assertLinkedTo(path.join(sb.agents, "skills", lib.name), lib.dir);
});

test("install --apply: user directory with the same name is preserved; PARTIAL and non-zero exit", () => {
  const sb = makeFixture("install-conflict");
  const userDir = path.join(sb.claude, "skills", "senior");
  fs.mkdirSync(userDir, { recursive: true });
  fs.writeFileSync(path.join(userDir, "mine.md"), "user\n");
  const r = cli(sb, ["install", "--apply"]);
  assert.equal(r.status, 1, `${r.stdout}\n${r.stderr}`);
  assert.match(r.stderr, /PARTIAL/);
  assert.match(r.stderr, /senior/);
  assert.doesNotMatch(r.stdout, /install: OK/);
  assert.equal(fs.readFileSync(path.join(userDir, "mine.md"), "utf8"), "user\n");
  const other = coreOf(sb.clone).find(s => s.name !== "senior" && !codexPolicyGapOf(s.dir));
  assertLinkedTo(path.join(sb.agents, "skills", other.name), other.dir);
  assertLinkedTo(path.join(sb.claude, "skills", other.name), other.dir);
});

// Codex 정책 공백(setup.sh codex_policy_gap / facade codexPolicyGap 과 같은 규칙): 명시 전용인데 openai.yaml 정책이 없다.
function codexPolicyGapOf(skillDir) {
  const text = fs.readFileSync(path.join(skillDir, "SKILL.md"), "utf8");
  const frontmatter = text.split(/^---\s*$/m)[1] ?? "";
  if (!/^disable-model-invocation:\s*true\s*$/m.test(frontmatter)) return false;
  const yamlPath = path.join(skillDir, "agents", "openai.yaml");
  const yaml = fs.existsSync(yamlPath) ? fs.readFileSync(yamlPath, "utf8") : "";
  return !/^[ \t]+allow_implicit_invocation:[ \t]*false[ \t]*(#.*)?$/m.test(yaml);
}

test("install --apply: explicit-only Core skills reach Codex through their policy file (f1, senior, 한글화)", () => {
  const sb = makeFixture("install-codex-explicit");
  for (const id of ["f1", "senior", "한글화"]) {
    const dir = path.join(sb.clone, "skills", id);
    assert.equal(codexPolicyGapOf(dir), false, `${id} must carry agents/openai.yaml allow_implicit_invocation: false`);
  }
  const r = cli(sb, ["install", "--apply"]);
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
  assert.doesNotMatch(r.stdout, /skip: Codex /);
  for (const id of ["f1", "senior", "한글화"]) {
    assertLinkedTo(path.join(sb.agents, "skills", id), path.join(sb.clone, "skills", id));
    assertLinkedTo(path.join(sb.claude, "skills", id), path.join(sb.clone, "skills", id));
  }
});

test("install --apply: explicit-only Skill without a policy file is skipped for Codex, then linked once the policy file exists", () => {
  const sb = makeFixture("install-codex-policy");
  // 정책 파일이 없는 명시 전용 Core fixture (작업 트리에만 둔다. install 은 작업 트리를 읽는다).
  const gapDir = path.join(sb.clone, "skills", "codex-gap-fixture");
  fs.mkdirSync(gapDir, { recursive: true });
  fs.writeFileSync(path.join(gapDir, "SKILL.md"), "---\nname: codex-gap-fixture\ndescription: \"fixture explicit-only core skill\"\ndisable-model-invocation: true\nmetadata:\n  source: born-here\n  summary: fixture explicit-only core skill\n  tier: core\n---\n\n# fixture\n");
  const gap = coreOf(sb.clone).find(s => s.name === "codex-gap-fixture");
  assert.ok(gap, "fixture must be discovered as a Core skill");
  assert.equal(codexPolicyGapOf(gap.dir), true);
  const r = cli(sb, ["install", "--apply"]);
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
  assert.match(r.stdout, /skip: Codex /);
  assert.match(r.stdout, /skipped=[1-9]/);
  assert.equal(fs.existsSync(path.join(sb.agents, "skills", gap.name)), false);
  const s = JSON.parse(cli(sb, ["status", "--json"]).stdout);
  const item = s.core_skills.codex.items.find(i => i.id === gap.name);
  assert.equal(item.state, "policy-gap");
  assert.equal(s.core_skills.codex.policy_gap >= 1, true);

  // 정책 파일이 생기면 (allow_implicit_invocation: false) 그때 Codex 링크를 만든다.
  fs.mkdirSync(path.join(gap.dir, "agents"), { recursive: true });
  fs.writeFileSync(path.join(gap.dir, "agents", "openai.yaml"), "policy:\n  allow_implicit_invocation: false\n");
  const again = cli(sb, ["install", "--apply"]);
  assert.equal(again.status, 0, `${again.stdout}\n${again.stderr}`);
  assertLinkedTo(path.join(sb.agents, "skills", gap.name), gap.dir);
});

test("install --apply: existing Codex link without explicit policy is preserved and reported as PARTIAL", () => {
  const sb = makeFixture("install-existing-policy-gap");
  const dir = path.join(sb.clone, "skills", "codex-existing-gap");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "SKILL.md"), "---\nname: codex-existing-gap\ndescription: fixture\ndisable-model-invocation: true\nmetadata:\n  source: born-here\n  summary: fixture\n  tier: core\n---\n\n# fixture\n");
  const link = path.join(sb.agents, "skills", "codex-existing-gap");
  fs.mkdirSync(path.dirname(link), { recursive: true });
  fs.symlinkSync(dir, link, "dir");
  const r = cli(sb, ["install", "--apply"]);
  assert.equal(r.status, 1, `${r.stdout}\n${r.stderr}`);
  assert.match(r.stderr, /PARTIAL/);
  assert.match(r.stderr, /Codex codex-existing-gap.*explicit-only policy/);
  assertLinkedTo(link, dir);
});

test("install --apply: unknown dangling shared link is preserved and reported as PARTIAL", () => {
  const sb = makeFixture("install-dangling-user-link");
  const link = path.join(sb.bin, "ohmyai");
  const target = path.join(sb.base, "missing-user-program");
  fs.mkdirSync(sb.bin, { recursive: true });
  fs.symlinkSync(target, link);
  const r = cli(sb, ["install", "--apply"]);
  assert.equal(r.status, 1, `${r.stdout}\n${r.stderr}`);
  assert.match(r.stderr, /PARTIAL/);
  assert.match(r.stderr, /ohmyai has a dangling link/);
  assert.equal(fs.readlinkSync(link), target);
});

test("install --apply: unknown dangling work-start link is preserved and reported as PARTIAL", () => {
  const sb = makeFixture("install-dangling-work-start");
  const link = path.join(sb.agents, "skills", "work-start");
  const target = path.join(sb.base, "missing-user-skill");
  fs.mkdirSync(path.dirname(link), { recursive: true });
  fs.symlinkSync(target, link);
  const r = cli(sb, ["install", "--apply"]);
  assert.equal(r.status, 1, `${r.stdout}\n${r.stderr}`);
  assert.match(r.stderr, /PARTIAL/);
  assert.match(r.stderr, /Codex work-start skill has a dangling link/);
  assert.equal(fs.readlinkSync(link), target);
});

test("install --apply: a legacy directory link or a non-directory skills root is FAIL, PARTIAL, exit 1 (other runtime still linked)", () => {
  const legacy = makeFixture("install-legacy-root");
  fs.mkdirSync(legacy.claude, { recursive: true });
  fs.symlinkSync(path.join(legacy.clone, "skills"), path.join(legacy.claude, "skills"), "dir");
  const a = cli(legacy, ["install", "--apply"]);
  assert.equal(a.status, 1, `${a.stdout}\n${a.stderr}`);
  assert.match(a.stderr, /PARTIAL/);
  assert.match(a.stderr, /legacy directory link/);
  assert.match(a.stdout, /CORE-LINKS: .* fail=[1-9]/);
  assert.ok(fs.lstatSync(path.join(legacy.claude, "skills")).isSymbolicLink(), "legacy link left untouched");
  const core = coreOf(legacy.clone).find(s => !codexPolicyGapOf(s.dir));
  assertLinkedTo(path.join(legacy.agents, "skills", core.name), core.dir);

  const file = makeFixture("install-file-root");
  fs.mkdirSync(file.agents, { recursive: true });
  fs.writeFileSync(path.join(file.agents, "skills"), "not a dir\n");
  const b = cli(file, ["install", "--apply"]);
  assert.equal(b.status, 1, `${b.stdout}\n${b.stderr}`);
  assert.match(b.stderr, /PARTIAL/);
  assert.match(b.stdout + b.stderr, /skills root is not a directory/);
});

test("config: a stale context.preload id warns, keeps list/get working, and does not turn context.inject back on", () => {
  const sb = makeFixture("config-stale");
  fs.mkdirSync(path.join(sb.cfg, "oh-my-ai"), { recursive: true });
  const keep = CORE_SKILLS[0];
  fs.writeFileSync(path.join(sb.cfg, "oh-my-ai", "config.json"), JSON.stringify({ context: { inject: "off", preload: ["retired-skill-xyz", keep] } }));
  const list = cli(sb, ["config", "list", "--json"]);
  assert.equal(list.status, 0, `${list.stdout}\n${list.stderr}`);
  const v = JSON.parse(list.stdout);
  assert.equal(v["context.inject"], "off");
  assert.deepEqual(v["context.preload"], [keep]);
  assert.match(list.stderr, /retired-skill-xyz.*no longer a Core skill/);
  assert.equal(cli(sb, ["config", "get", "context.inject"]).stdout.trim(), '"off"');

  // hook 이 읽는 설정 로더도 inject=off 를 유지해야 한다 (예전: ConfigError → 기본값 on).
  const probe = spawnSync(process.execPath, ["--input-type=module", "-e",
    `import { loadContextConfig } from ${JSON.stringify(path.join(sb.clone, "scripts", "lib", "oh-my-ai-context.mjs"))};
     process.stdout.write(JSON.stringify(loadContextConfig(process.env)));`], { env: envFor(sb), encoding: "utf8" });
  assert.equal(probe.status, 0, probe.stderr);
  const ctx = JSON.parse(probe.stdout);
  assert.equal(ctx.ok, true);
  assert.equal(ctx.inject, "off");

  const set = cli(sb, ["config", "set", "context.preload", keep]);
  assert.equal(set.status, 0, `${set.stdout}\n${set.stderr}`);
  assert.equal(cli(sb, ["config", "get", "context.inject"]).stdout.trim(), '"off"');
});

test("install dry-run: prints exact planned links and creates nothing", () => {
  const sb = makeFixture("install-plan");
  const before = snapshot(sb.home);
  const r = cli(sb, ["install"]);
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
  const senior = coreOf(sb.clone).find(s => s.name === "senior");
  assert.ok(r.stdout.includes(`plan: Claude senior  ${path.join(sb.claude, "skills", "senior")} -> ${senior.dir}`));
  assert.deepEqual(snapshot(sb.home), before);
});

test("update --apply: a Core skill that appears upstream is linked for both runtimes", () => {
  const sb = makeFixture("update-new-core");
  pushPeerCommit(sb, "skills/brand-new-core/SKILL.md", "---\nname: brand-new-core\ndescription: \"fixture\"\nmetadata:\n  source: born-here\n  summary: fixture core skill\n  tier: core\n---\n\n# fixture\n");
  const r = cli(sb, ["update", "--apply"]);
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
  assertLinkedTo(path.join(sb.claude, "skills", "brand-new-core"), path.join(sb.clone, "skills", "brand-new-core"));
  assertLinkedTo(path.join(sb.agents, "skills", "brand-new-core"), path.join(sb.clone, "skills", "brand-new-core"));
});

test("preload clip: a cut never splits a backtick span or a bare token, and the id line stays whole", () => {
  // 백틱 span 이 상한 안에서 열린 채 끝나면 span 시작 전에서 자른다.
  assert.equal(clipSummary(`abc \`${"y".repeat(80)}\` tail`), "abc…");
  // 공백 없는 긴 토큰(경로·식별자) 한가운데면 토큰 시작 전에서 자른다.
  assert.equal(clipSummary(`ab ${"p".repeat(80)}`), "ab…");
  // 닫힌 span 뒤 토큰이 상한을 넘으면 그 토큰만 뺀다.
  assert.equal(clipSummary(`\`a b\` ${"z".repeat(80)}`), "`a b`…");
  // 일반 문장은 기존처럼 상한-1 글자 + …
  const prose = "가".repeat(100);
  assert.equal(Array.from(clipSummary(prose)).length, PRELOAD_SUMMARY_CHARS);

  const samples = [
    "`scripts/lib/oh-my-ai-facade.mjs` 를 고치고 `models` 서브커맨드를 추가하는 긴 설명 문장입니다 그리고 더 길게 이어짐",
    "경로 scripts/lib/some/very/deep/path/to/a/module-with-long-name.mjs 를 참조하는 요약 문장이 상한을 넘는다 끝",
    "a `b c d` e `f g h i j k l m n o p q r s t u v w x y z aa bb cc dd ee ff gg hh ii jj kk ll mm nn` tail words",
  ];
  for (const s of samples) {
    const clipped = clipSummary(s);
    assert.ok(Array.from(clipped).length <= PRELOAD_SUMMARY_CHARS, clipped);
    assert.ok(clipped.endsWith("…"), clipped);
    const kept = clipped.slice(0, -1);
    assert.ok(s.startsWith(kept), `${kept} is not a prefix`);
    assert.equal((kept.match(/`/g) ?? []).length % 2, 0, `split backtick span: ${kept}`);
    // 잘린 지점이 ASCII 식별자·경로 토큰 한가운데면 실패. 한글 문장 중간 절단은 허용.
    const tail = s.slice(kept.length).split(/\s/)[0] ?? "";
    const head = kept.split(/\s/).pop() ?? "";
    const straddles = head.length > 0 && tail.length > 0 && /[A-Za-z0-9_./\\-]/.test(head + tail);
    assert.ok(!straddles, `cut inside token: ${kept}`);
  }

  const fx = fs.mkdtempSync(path.join(root, "preload-token-"));
  const dir = path.join(fx, "skills", "work-start");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "SKILL.md"),
    `---\nname: work-start\ndescription: test\nmetadata:\n  summary: ${samples[0]}\n---\n\n# body\n`);
  const block = buildPreloadBlock(fx, ["work-start"]);
  const line = block.text.split("\n").find(l => l.startsWith("- work-start — "));
  assert.ok(line, block.text);
  assert.ok(line.startsWith("- work-start — "));
  assert.ok(block.bytes <= PRELOAD_BYTE_CAP);
});

// model policy 스텁 (#227 scripts/model-policy.mjs 의 출력 형태를 따른다).
// status 는 describeActivePolicy() JSON 을 항상 출력하고 VALID 가 아니면 exit 1.
// 그 밖의 서브커맨드는 받은 argv 를 되돌려 준다. mode.txt: ok | draft | missing | garbage.
function writeModelStub(sb, mode = "ok") {
  const dir = path.join(sb.clone, "scripts");
  fs.writeFileSync(path.join(dir, "model-policy.mjs"), [
    "import fs from 'node:fs';",
    "import path from 'node:path';",
    "import { fileURLToPath } from 'node:url';",
    "const here = path.dirname(fileURLToPath(import.meta.url));",
    "const mode = fs.readFileSync(path.join(here, 'stub-mode.txt'), 'utf8').trim();",
    "const argv = process.argv.slice(2);",
    "if (argv[0] === 'status') {",
    "  if (mode === 'garbage') { console.log('not json'); process.exit(0); }",
    "  if (mode === 'missing') { console.log(JSON.stringify({ path: '/x', via: 'default', status: 'POLICY_MISSING', errors: [], advisory: ['cost_limits'] })); process.exit(1); }",
    "  const show = argv.includes('--show-approver');",
    "  const base = { path: '/x', via: 'default', errors: [], advisory: ['cost_limits'], policy_version: '2026.11.25-1', previous_version: null, enabled_models: [], roles: ['senior'] };",
    "  // #227 dfda659+ 출력: policy_status / approved_by / approved_at. approved_by 는 기본 마스킹, --show-approver 시 전체.",
    "  const approver = show ? 'owner-fixture' : 'ow***';",
    "  if (mode === 'legacy') { console.log(JSON.stringify({ ...base, status: 'VALID' })); process.exit(0); }",
    "  if (mode === 'draft') { console.log(JSON.stringify({ ...base, status: 'POLICY_NOT_APPROVED', policy_status: 'DRAFT_CANDIDATE', approved_by: null, approved_at: null })); process.exit(1); }",
    "  console.log(JSON.stringify({ ...base, status: 'VALID', policy_status: 'ACTIVE', approved_by: approver, approved_at: '2026-11-25T00:00:00Z' }));",
    "  process.exit(0);",
    "}",
    "console.log(JSON.stringify({ argv }));",
    "process.exit(argv.some(a => a.startsWith('fail')) ? 3 : 0);",
    "",
  ].join("\n"));
  fs.writeFileSync(path.join(dir, "stub-mode.txt"), `${mode}\n`);
}

test("models: absent script prints not-available, status exits 0, mutating exits 2", () => {
  const sb = makeFixture("models-absent");
  // makeFixture 는 레포 전체를 복사하므로 #227 스크립트가 존재한다. 부재 상태를 만들려면 직접 지운다.
  const modelScript = path.join(sb.clone, "scripts", "model-policy.mjs");
  fs.rmSync(modelScript, { force: true });
  assert.equal(fs.existsSync(modelScript), false, "fixture must truly lack scripts/model-policy.mjs");
  const st = cli(sb, ["models", "status"]);
  assert.equal(st.status, 0, st.stderr);
  assert.match(st.stdout, /model policy: not available in this source \(requires #227\)/);
  for (const args of [["models", "apply", "p.json", "--apply"], ["models", "rollback", "--apply"]]) {
    const r = cli(sb, args);
    assert.equal(r.status, 2, `${args.join(" ")}: ${r.stdout}${r.stderr}`);
    assert.match(r.stderr, /not available in this source/);
  }
  const line = JSON.parse(cli(sb, ["status", "--json"]).stdout).model_policy;
  assert.equal(line.state, "not available");
  assert.match(cli(sb, ["status"]).stdout, /model policy  not available \(requires #227\)/);
});

test("models: passthrough of each subcommand, --apply gate, exit status propagated", () => {
  const sb = makeFixture("models-passthrough");
  writeModelStub(sb, "ok");
  const argvOf = r => JSON.parse(r.stdout.trim().split("\n").pop()).argv;

  assert.deepEqual(argvOf(cli(sb, ["models", "validate", "p.json"])), ["validate", "p.json"]);
  assert.deepEqual(argvOf(cli(sb, ["models", "diff", "p.json"])), ["diff", "p.json"]);
  assert.deepEqual(
    argvOf(cli(sb, ["models", "check", "--role", "R", "--runtime", "claude", "--risk", "low", "--model", "M"])),
    ["check", "--role", "R", "--runtime", "claude", "--risk", "low", "--model", "M"],
  );
  // --apply 는 파사드 게이트이므로 스크립트로 넘어가지 않는다 (스크립트는 값 없는 플래그를 usage 오류로 거부).
  assert.deepEqual(argvOf(cli(sb, ["models", "apply", "p.json", "--apply"])), ["apply", "p.json"]);
  assert.deepEqual(argvOf(cli(sb, ["models", "rollback", "--apply"])), ["rollback"]);
  // validate 는 파일 없이도 스크립트 기본 경로를 본다.
  assert.deepEqual(argvOf(cli(sb, ["models", "validate"])), ["validate"]);

  // --apply 없이는 스크립트를 부르지 않는다.
  const noApply = cli(sb, ["models", "apply", "p.json"]);
  assert.equal(noApply.status, 2);
  assert.doesNotMatch(noApply.stdout, /argv/);
  assert.equal(cli(sb, ["models", "rollback"]).status, 2);
  // --show-approver 는 status 에만 passthrough 된다.
  assert.equal(JSON.parse(cli(sb, ["models", "status", "--show-approver"]).stdout).approved_by, "owner-fixture");
  assert.equal(JSON.parse(cli(sb, ["models", "status"]).stdout).approved_by, "ow***");
  assert.equal(cli(sb, ["models", "validate", "--show-approver"]).status, 2);
  // apply/diff 는 후보 파일이 필요하다.
  assert.equal(cli(sb, ["models", "apply", "--apply"]).status, 2);
  assert.equal(cli(sb, ["models", "diff"]).status, 2);
  assert.equal(cli(sb, ["models", "bogus"]).status, 2);
  // 스크립트 종료 코드를 그대로 돌려준다.
  assert.equal(cli(sb, ["models", "diff", "fail.json"]).status, 3);
});

test("models: status line shows version, approval and validation result for each policy state", () => {
  const sb = makeFixture("models-status-line");
  writeModelStub(sb, "ok");
  assert.match(cli(sb, ["status"]).stdout, /model policy  2026\.11\.25-1 · ACTIVE · approved_by ow\*\*\* · validation VALID/);
  const ok = JSON.parse(cli(sb, ["status", "--json"]).stdout).model_policy;
  assert.deepEqual(ok, {
    state: "configured", version: "2026.11.25-1", approval: "ACTIVE", approval_source: "reported",
    approved_by: "ow***", approved_at: "2026-11-25T00:00:00Z", validation: "VALID",
  });

  // 스크립트 status 는 DRAFT 정책에 exit 1 을 주지만 JSON 은 그대로 읽는다. policy_status 를 직접 쓴다.
  writeModelStub(sb, "draft");
  assert.match(cli(sb, ["status"]).stdout, /model policy  2026\.11\.25-1 · DRAFT_CANDIDATE · validation POLICY_NOT_APPROVED/);
  const draft = JSON.parse(cli(sb, ["status", "--json"]).stdout).model_policy;
  assert.equal(draft.approval, "DRAFT_CANDIDATE");
  assert.equal(draft.approval_source, "reported");
  assert.equal(draft.approved_by, null);
  assert.equal(cli(sb, ["status", "--json"]).status, 0);

  // 구버전 #227 (policy_status 없음): status 로 추론하고 (inferred) 로 표시한다.
  writeModelStub(sb, "legacy");
  assert.match(cli(sb, ["status"]).stdout, /model policy  2026\.11\.25-1 · ACTIVE \(inferred\) · validation VALID/);
  const legacy = JSON.parse(cli(sb, ["status", "--json"]).stdout).model_policy;
  assert.equal(legacy.approval_source, "inferred");
  assert.equal(legacy.approved_by, null);

  // facade 상태 줄은 --show-approver 없이 호출되므로 전체 승인자가 나오지 않는다.
  writeModelStub(sb, "ok");
  assert.doesNotMatch(cli(sb, ["status"]).stdout, /owner-fixture/);

  writeModelStub(sb, "missing");
  assert.match(cli(sb, ["status"]).stdout, /model policy  not configured\n/);
  assert.equal(JSON.parse(cli(sb, ["status", "--json"]).stdout).model_policy.state, "not configured");

  writeModelStub(sb, "garbage");
  assert.match(cli(sb, ["status"]).stdout, /model policy  not configured \(UNREADABLE\)/);
});

// RPL-608: 설치가 정상이어도 docs 클론이 없으면 조회는 0건이다. doctor 가 상태를 구분해 알리되 받거나 종료 코드를 바꾸지 않는다.
function docsFixture(name, ids) {
  const sb = makeFixture(name);
  const docs = path.join(sb.base, "docs-root");
  fs.mkdirSync(docs);
  const file = path.join(sb.base, "repos.json");
  fs.writeFileSync(file, JSON.stringify({ repos: ids.map(id => ({ id, about: `${id} 설명`, remote: `https://example.com/o/${id}`, branch: "main" })) }));
  // git 호출을 기록하고 실제 git 으로 넘긴다. DOCS_GIT_FAIL 이 있으면 docs 폴더 대상 호출만 실패시킨다.
  const stub = path.join(sb.base, "stub");
  const log = path.join(sb.base, "git.log");
  fs.mkdirSync(stub);
  const basePath = envFor(sb).PATH;
  const realGit = basePath.split(path.delimiter).map(d => path.join(d, "git")).find(p => fs.existsSync(p));
  fs.writeFileSync(path.join(stub, "git"), `#!/bin/sh
echo "$*" >> '${log}'
case "$DOCS_GIT_FAIL:$*" in
  1:*docs-root*) echo "fatal: cannot use https://user:s3cret@example.com/x" >&2; exit 128;;
  kill:*docs-root*) kill -9 $$;;
  hang:*docs-root*) exec sleep 12;;
esac
exec '${realGit}' "$@"
`, { mode: 0o755 });
  const run = (args = [], extra = {}) => cli(sb, ["doctor", ...args], { OHMYAI_DOCS_ROOT: docs, OHMYAI_KNOWLEDGE_REPO_CONFIG: file, PATH: `${stub}${path.delimiter}${basePath}`, ...extra });
  // 실제 clone 과 같은 모양: origin 주소와, 다 받은 경우에만 origin/main 이 있다.
  const clone = (id, { remote = `https://example.com/o/${id}`, full = true } = {}) => {
    const dir = path.join(docs, id);
    fs.mkdirSync(dir);
    git(dir, ["init", "-q"]);
    if (remote) git(dir, ["remote", "add", "origin", remote]);
    if (full) {
      git(dir, ["commit", "-q", "--allow-empty", "-m", "x"]);
      git(dir, ["update-ref", "refs/remotes/origin/main", "HEAD"]);
    }
    return dir;
  };
  const noNetwork = () => assert.doesNotMatch(fs.readFileSync(log, "utf8"), /(^|\s)(clone|fetch|pull|ls-remote|submodule)(\s|$)/m);
  return { docs, run, clone, noNetwork };
}

test("doctor: 문서 연결을 0/N·일부·전부로 구분하고, 받거나 종료 코드를 바꾸지 않는다", () => {
  const { docs, run, clone, noNetwork } = docsFixture("doctor-docs-root", ["docs-a", "docs-b"]);
  const none = run();
  assert.match(none.stdout, /지식 문서 연결 \(설치됨 ≠ 문서에 닿음\)/);
  assert.match(none.stdout, /연결 안 됨 \(0\/2/);
  assert.match(none.stdout, /연결됨 0 · 다른 저장소 0 · 받다가 끊김 0 · 없음 2\n/);
  assert.ok(none.stdout.includes(`git clone -- 'https://example.com/o/docs-a' '${docs}/docs-a'`), none.stdout);
  assert.match(none.stdout, /환경 변수 OHMYAI_DOCS_ROOT 로 지정/);
  assert.doesNotMatch(none.stdout, /--root/, "doctor 는 --root 를 받지 않는다");
  assert.deepEqual(fs.readdirSync(docs), [], "doctor 가 스스로 받으면 안 된다");

  // 주소 비교는 resolve 와 같다: 프로토콜·.git·대소문자가 달라도 같은 저장소다.
  clone("docs-a", { remote: "git@example.com:O/docs-a.git" });
  const some = run();
  assert.match(some.stdout, /일부만 연결됨 \(1\/2/);
  assert.doesNotMatch(some.stdout, /git clone -- 'https:\/\/example\.com\/o\/docs-a'/);

  fs.mkdirSync(path.join(docs, "docs-b"));
  assert.match(run().stdout, /일부만 연결됨 \(1\/2[\s\S]*git 클론이 아님: docs-b/);
  fs.rmdirSync(path.join(docs, "docs-b"));

  clone("docs-b");
  const all = run();
  assert.match(all.stdout, /모두 연결됨 \(2\/2/);
  assert.doesNotMatch(all.stdout, /받는 명령/);
  assert.equal(none.status, all.status, "문서 연결 여부는 종료 코드에 영향을 주지 않는다");
  noNetwork();
});

test("doctor: 이름만 같은 다른 저장소는 연결로 세지 않고, 주소의 인증 정보를 내지 않는다", () => {
  const { run, clone, noNetwork } = docsFixture("doctor-docs-other", ["docs-a", "docs-b", "docs-c"]);
  clone("docs-a", { remote: "https://user:s3cret@example.com/fork/docs-a?token=s3cret" });
  clone("docs-b", { remote: "https://user:p@s3cret@example.com/fork/docs-b" });
  clone("docs-c", { remote: null });
  const r = run();
  assert.match(r.stdout, /연결 안 됨 \(0\/3/);
  assert.match(r.stdout, /연결됨 0 · 다른 저장소 3 · 받다가 끊김 0 · 없음 0\n/);
  assert.ok(r.stdout.includes("다른 저장소: docs-a (기대: https://example.com/o/docs-a / 실제: https://example.com/fork/docs-a)"), r.stdout);
  assert.match(r.stdout, /다른 저장소: docs-c \(.*실제: 없음\)/);
  assert.doesNotMatch(r.stdout + r.stderr, /s3cret/);
  assert.match(r.stdout, /필요한 자료가 있는지 먼저 직접 확인/);
  assert.doesNotMatch(r.stdout, /rm -/);
  noNetwork();
});

test("doctor: 자르기 전 주소에 인증 정보가 섞이면 숨기고, 정상 주소는 그대로 보인다", () => {
  const remotes = {
    "docs-a": "https://user:LEAK4/a?b@github.com/x/pq",
    "docs-b": "user:LEAK5@github.com/x/scpw",
    "docs-c": "git@github.com:x/ssh.git",
    "docs-d": "https://github.com/x/plain",
    "docs-e": "https://x-access-token:LEAK6@github.com/x/token.git",
  };
  const { run, clone } = docsFixture("doctor-docs-redact", Object.keys(remotes));
  for (const [id, remote] of Object.entries(remotes)) clone(id, { remote });
  const r = run();
  assert.doesNotMatch(r.stdout + r.stderr, /LEAK/);
  assert.equal(r.stdout.match(/실제: \(인증 정보가 섞여/g)?.length, 2, r.stdout);
  for (const shown of ["git@github.com:x/ssh.git", "https://github.com/x/plain", "https://github.com/x/token.git"]) assert.ok(r.stdout.includes(`실제: ${shown})`), r.stdout);
});

test("doctor: git 이 멈춰도 저장소 수만큼 기다리지 않고 확인 못 함으로 알린다", () => {
  const ids = ["docs-a", "docs-b", "docs-c", "docs-d"];
  const { run, clone } = docsFixture("doctor-docs-hang", ids);
  for (const id of ids) clone(id);
  const timed = extra => { const t = Date.now(); const r = run([], extra); return { r, ms: Date.now() - t }; };
  const base = timed({});
  const hung = timed({ DOCS_GIT_FAIL: "hang" });
  assert.match(hung.r.stdout, /연결됨 0 .* 확인 못 함 4\n/);
  assert.match(hung.r.stdout, /확인 못 함: docs-a \(git 이 5초 안에 끝나지 않음\)/);
  assert.equal(hung.r.status, base.r.status);
  assert.ok(hung.ms - base.ms < 10000, `멈춘 git 때문에 ${hung.ms - base.ms}ms 더 걸렸다`);
});

test("doctor: 섞인 네 상태를 나눠 세고, 종료 코드와 --strict 결과는 그대로다", () => {
  const { docs, run, clone, noNetwork } = docsFixture("doctor-docs-mixed", ["docs-a", "docs-b", "docs-c", "docs-d"]);
  const before = [run().status, run(["--strict"]).status];
  clone("docs-a");
  clone("docs-b", { remote: "https://example.com/other/docs-b" });
  const cut = clone("docs-c", { full: false });
  const r = run();
  assert.match(r.stdout, /일부만 연결됨 \(1\/4/);
  assert.match(r.stdout, /연결됨 1 · 다른 저장소 1 · 받다가 끊김 1 · 없음 1\n/);
  assert.match(r.stdout, /받다가 끊김: docs-c \(origin\/main 없음\)/);
  assert.match(r.stdout, /already exists 로 실패한다/);
  assert.match(r.stdout, /클론 없음 \(1\/4\): docs-d/);
  assert.doesNotMatch(r.stdout, /rm -|--root/);
  assert.deepEqual([r.status, run(["--strict"]).status], before);
  assert.deepEqual(fs.readdirSync(docs), ["docs-a", "docs-b", "docs-c"]);
  assert.ok(fs.existsSync(path.join(cut, ".git")), "doctor 는 폴더를 지우지 않는다");
  noNetwork();
});

test("doctor: git 실행이 실패하면 연결로 세지 않고 확인 못 함으로 알린다", () => {
  const { run, clone } = docsFixture("doctor-docs-gitfail", ["docs-a"]);
  clone("docs-a");
  const ok = run();
  assert.match(ok.stdout, /모두 연결됨 \(1\/1/);
  for (const mode of ["1", "kill"]) {
    const r = run([], { DOCS_GIT_FAIL: mode });
    assert.match(r.stdout, /연결 안 됨 \(0\/1/);
    assert.match(r.stdout, /없음 0 · 확인 못 함 1\n/);
    assert.match(r.stdout, /확인 못 함: docs-a \(/);
    assert.doesNotMatch(r.stdout, /s3cret/);
    assert.equal(r.status, ok.status);
  }
});

test("pr-finish (RPL-334): 인자 오류는 exit 2, 어느 cwd 에서나 pr-finish.mjs 로 전달, help 에 노출", () => {
  const sb = makeFixture("pr-finish");
  const elsewhere = fs.mkdtempSync(path.join(sb.base, "elsewhere-"));
  // 잘못된 인자: 네트워크 호출 전에 사용법 오류로 끝나야 한다.
  const bad = cli(sb, ["pr-finish", "--repo", "bad", "--pr", "1", "--sha", "x"], {}, { cwd: elsewhere });
  assert.equal(bad.status, 2, bad.stderr);
  assert.match(bad.stderr, /사용법: node scripts\/pr-finish\.mjs/);
  const unknown = cli(sb, ["pr-finish", "--nope"], {}, { cwd: elsewhere });
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /알 수 없는 옵션/);
  // 심링크로 불러도(설치된 ~/.local/bin/oh-my-ai 형태) 같은 결과여야 한다.
  fs.mkdirSync(sb.bin, { recursive: true });
  const link = path.join(sb.bin, "oh-my-ai");
  fs.symlinkSync(path.join(sb.clone, "scripts", "oh-my-ai.mjs"), link);
  const viaLink = spawnSync(process.execPath, [link, "pr-finish", "--pr", "0"], { cwd: elsewhere, env: envFor(sb), encoding: "utf8" });
  assert.equal(viaLink.status, 2, viaLink.stderr);
  assert.match(viaLink.stderr, /--repo <owner\/repo> 가 필요합니다/);
  assert.match(cli(sb, ["help"]).stdout, /pr-finish --repo/);
  assert.match(cli(sb, ["bogus"]).stderr, /oh-my-ai pr-finish --repo/);
});

finish("oh-my-ai cli tests (B)");
