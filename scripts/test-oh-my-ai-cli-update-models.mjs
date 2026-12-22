#!/usr/bin/env node
// ohmyai / oh-my-ai 파사드 테스트: config·install 미리보기·update·preload·models·pr-finish.
// 실제 setup.sh 를 부르는 명령이 1회에 수 초 걸려, 러너의 파일별 300초 제한에 여유를 두려고 파일을 나눴다.
// 경로는 모두 임시 디렉터리 안이고 네트워크를 쓰지 않는다(test-oh-my-ai-cli-doctor-install.mjs 와 같다).

import { buildPreloadBlock, clipSummary, PRELOAD_BYTE_CAP, PRELOAD_SUMMARY_CHARS } from "./lib/oh-my-ai-context.mjs";
import {
  assert, spawnSync, fs, path, CORE_SKILLS, root, test, envFor, cli, coreOf, assertLinkedTo,
  makeFixture, pushPeerCommit, snapshot, finish,
} from "./lib/oh-my-ai-cli-test-kit.mjs";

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

// RPL-150: update 가 훅 설정을 갱신하지 않으면 옛 설치에 새 관리 훅이 영영 생기지 않는다.
const readJson = file => JSON.parse(fs.readFileSync(file, "utf8"));
const writeJson = (file, value) => fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
const flatHooks = settings => Object.entries(settings.hooks)
  .flatMap(([event, groups]) => groups.flatMap(g => g.hooks.map(h => JSON.stringify([event, g.matcher ?? null, h]))))
  .sort();
// 경로·종류뿐 아니라 파일 내용과 링크 대상까지 비교한다.
const contentSnapshot = dir => snapshot(dir).map(line => {
  const [p, kind] = line.split("|");
  if (kind === "file") return `${line}|${fs.readFileSync(p, "utf8")}`;
  return kind === "link" ? `${line}|${fs.readlinkSync(p)}` : line;
});

test("RPL-150 update --apply: 옛 설치에 빠진 관리 훅이 생기고 사용자 것은 그대로이며 신규 설치와 같다", () => {
  const sb = makeFixture("update-refresh-hooks");
  const claudeFile = path.join(sb.claude, "settings.json");
  const codexFile = path.join(sb.codex, "hooks.json");
  const installed = cli(sb, ["install", "--apply"]);
  assert.equal(installed.status, 0, `${installed.stdout}\n${installed.stderr}`);

  // 옛 설치: 관리 훅(Claude Stop, Codex SessionEnd)이 아직 없던 때의 설정 + 사용자가 넣은 훅·설정·Skill.
  const userHook = { type: "command", command: "echo user-hook" };
  const oldClaude = readJson(claudeFile);
  delete oldClaude.hooks.Stop;
  oldClaude.hooks.UserPromptSubmit.push({ hooks: [userHook] });
  oldClaude.model = "user-choice";
  oldClaude.permissions = { allow: ["Bash(ls:*)"] };
  writeJson(claudeFile, oldClaude);
  const oldCodex = readJson(codexFile);
  delete oldCodex.hooks.SessionEnd;
  oldCodex.hooks.UserPromptSubmit.push({ hooks: [userHook] });
  writeJson(codexFile, oldCodex);
  const userSkill = path.join(sb.claude, "skills", "my-own-skill", "SKILL.md");
  fs.mkdirSync(path.dirname(userSkill), { recursive: true });
  fs.writeFileSync(userSkill, "user skill\n");

  pushPeerCommit(sb, "peer-hooks.txt", "x\n");
  const first = cli(sb, ["update", "--apply"]);
  assert.equal(first.status, 0, `${first.stdout}\n${first.stderr}`);
  assert.match(first.stdout, /update --apply: OK/);
  const claude = readJson(claudeFile);
  const codex = readJson(codexFile);
  assert.ok(claude.hooks.Stop, "Claude Stop hook must be added by update");
  assert.ok(codex.hooks.SessionEnd, "Codex SessionEnd hook must be added by update");
  assert.equal(claude.model, "user-choice");
  assert.deepEqual(claude.permissions, { allow: ["Bash(ls:*)"] });
  assert.equal(fs.readFileSync(userSkill, "utf8"), "user skill\n");

  // 같은 소스를 빈 HOME 에 새로 설치한 결과와 관리 훅이 같다. 남는 차이는 사용자 훅 하나뿐이다.
  const home = path.join(sb.base, "fresh-home");
  fs.mkdirSync(home);
  const freshDirs = {
    HOME: home,
    CLAUDE_DIR: path.join(home, ".claude"),
    CODEX_DIR: path.join(home, ".codex"),
    AGENT_DIR: path.join(home, ".agents"),
    LOCAL_BIN: path.join(home, ".local", "bin"),
  };
  const fresh = cli(sb, ["install", "--apply"], freshDirs);
  assert.equal(fresh.status, 0, `${fresh.stdout}\n${fresh.stderr}`);
  const userEntry = JSON.stringify(["UserPromptSubmit", null, userHook]);
  for (const [updated, freshFile] of [
    [claude, path.join(freshDirs.CLAUDE_DIR, "settings.json")],
    [codex, path.join(freshDirs.CODEX_DIR, "hooks.json")],
  ]) {
    assert.deepEqual(flatHooks(updated), [...flatHooks(readJson(freshFile)), userEntry].sort());
  }

  const before = contentSnapshot(sb.home);
  const second = cli(sb, ["update", "--apply"]);
  assert.equal(second.status, 0, `${second.stdout}\n${second.stderr}`);
  assert.deepEqual(contentSnapshot(sb.home), before, "a second update must change nothing");
});

test("RPL-150 update --apply: 훅 병합이 실패하면 OK 라고 하지 않고 나머지 단계는 끝까지 실행한다", () => {
  const sb = makeFixture("update-shared-fail");
  const file = path.join(sb.claude, "settings.json");
  fs.mkdirSync(sb.claude, { recursive: true });
  const broken = "{ user is editing\n";
  fs.writeFileSync(file, broken);
  const r = cli(sb, ["update", "--apply"]);
  assert.equal(r.status, 1, `${r.stdout}\n${r.stderr}`);
  assert.match(r.stderr, /PARTIAL: 1 step\(s\) failed/);
  assert.match(r.stderr, /\[shared\]/);
  assert.doesNotMatch(r.stdout, /update --apply: OK/);
  assert.equal(fs.readFileSync(file, "utf8"), broken);
  assert.match(r.stdout, /CORE-LINKS: /);
  assert.match(r.stdout, /=== oh-my-ai doctor \(read-only\) ===/);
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

finish("oh-my-ai cli tests (update, models)");
