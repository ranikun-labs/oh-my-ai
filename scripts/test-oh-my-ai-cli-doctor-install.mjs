#!/usr/bin/env node
// ohmyai / oh-my-ai 파사드 테스트.
// 모든 경로(HOME, XDG, CLAUDE/CODEX/AGENT/LOCAL_BIN, TMPDIR)는 임시 디렉터리 안이다.
// 원격은 로컬 bare 저장소이며 네트워크를 쓰지 않는다. 원본 레포는 읽기만 하고 복사본에서 작업한다.

import { discoverSkills } from "./lib/skill-discovery.mjs";
import {
  assert, fs, path, test, cli, coreOf, assertLinkedTo, makeFixture, finish,
} from "./lib/oh-my-ai-cli-test-kit.mjs";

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
  assert.deepEqual(Object.keys(s.auto_update), ["installed_sha", "checkout_sha", "install_status", "target_sha", "target_note", "channel", "mode", "last_checked_at", "last_result", "install_state"]);
  assert.equal(JSON.stringify(s.auto_update).includes(sb.clone), false, "저장소 경로를 넣지 않는다");
  assert.match(cli(sb, ["status"]).stdout, /-- 자동 갱신 \(원격은 부르지 않음\) --\n  설치 SHA /);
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

finish("oh-my-ai cli tests (B)");
