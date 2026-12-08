#!/usr/bin/env node
// RPL-317: 승인 레벨 결정(approvalLevel)과 자기 상향 방지 PreToolUse 가드 테스트.
// 모든 파일은 임시 디렉터리 안에서만 만든다.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { approvalLevel, runMode } from "./lib/oh-my-ai-facade.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "approval-level-"));
process.on("exit", () => fs.rmSync(tmp, { recursive: true, force: true }));
let failed = 0;
const ok = (name, fn) => {
  try { fn(); console.log(`PASS ${name}`); } catch (e) { failed += 1; console.log(`FAIL ${name}\n  ${e.message}`); }
};

// ---- approvalLevel ----
const repo = path.join(tmp, "repo");
fs.mkdirSync(path.join(repo, "profiles", "local", "p"), { recursive: true });
const profile = (text) => fs.writeFileSync(path.join(repo, "profiles", "local", "p", "PROFILE.md"), text);

ok("AL-001 default is report", () => assert.deepEqual(approvalLevel(repo, {}), { value: "report", source: "default" }));
ok("AL-002 env wins over profile", () => {
  profile("HARNESS_APPROVAL_LEVEL=delegate\n");
  assert.deepEqual(approvalLevel(repo, { HARNESS_APPROVAL_LEVEL: "careful", HARNESS_PROFILE: "p" }), { value: "careful", source: "env" });
});
ok("AL-003 profile line is read", () => {
  profile("# x\nHARNESS_APPROVAL_LEVEL=delegate\n");
  assert.deepEqual(approvalLevel(repo, { HARNESS_PROFILE: "p" }), { value: "delegate", source: "profile" });
});
ok("AL-004 unknown value falls back to report, never delegate", () => {
  const r = approvalLevel(repo, { HARNESS_APPROVAL_LEVEL: "yolo" });
  assert.equal(r.value, "report");
  assert.equal(r.invalid, "yolo");
  profile("HARNESS_APPROVAL_LEVEL=Delegate\n");
  assert.equal(approvalLevel(repo, { HARNESS_PROFILE: "p" }).value, "report");
});
ok("AL-005 placeholder line in profile docs is not a value", () => {
  profile("`HARNESS_APPROVAL_LEVEL=<v>` 형식\n");
  assert.equal(approvalLevel(repo, { HARNESS_PROFILE: "p" }).source, "default");
});

// ---- runMode (RPL-349) ----
ok("RM-001 default is goal", () => assert.deepEqual(runMode(repo, {}), { value: "goal", source: "default" }));
ok("RM-002 env wins over profile", () => {
  profile("HARNESS_RUN_MODE=goal\n");
  assert.deepEqual(runMode(repo, { HARNESS_RUN_MODE: "step", HARNESS_PROFILE: "p" }), { value: "step", source: "env" });
});
ok("RM-003 profile line is read, placeholder is not", () => {
  profile("# x\nHARNESS_RUN_MODE=step\n");
  assert.deepEqual(runMode(repo, { HARNESS_PROFILE: "p" }), { value: "step", source: "profile" });
  profile("`HARNESS_RUN_MODE=<v>` 형식\n");
  assert.equal(runMode(repo, { HARNESS_PROFILE: "p" }).source, "default");
});
ok("RM-004 unknown value becomes step (not goal) and is flagged", () => {
  const r = runMode(repo, { HARNESS_RUN_MODE: "yolo" });
  assert.equal(r.value, "step");
  assert.equal(r.invalid, "yolo");
  profile("HARNESS_RUN_MODE=Goal\n");
  assert.equal(runMode(repo, { HARNESS_PROFILE: "p" }).value, "step");
});

// ---- PreToolUse guard through the real dispatcher ----
const env = { ...process.env, XDG_STATE_HOME: path.join(tmp, "state"), XDG_CONFIG_HOME: path.join(tmp, "cfg") };
function hook(event) {
  const r = spawnSync(process.execPath, [path.join(root, "scripts", "oh-my-ai.mjs"), "hook", "claude", "PreToolUse"], {
    input: JSON.stringify(event), encoding: "utf8", env, cwd: tmp,
  });
  const out = r.stdout.trim();
  const json = out ? JSON.parse(out.split("\n")[0]) : null;
  return { status: r.status, decision: json?.hookSpecificOutput?.permissionDecision ?? null, reason: json?.hookSpecificOutput?.permissionDecisionReason ?? "" };
}
const REASON = "승인 레벨은 Owner만 바꿉니다. 변경이 필요하면 Owner에게 요청하세요.";
const bash = (command) => ({ tool_name: "Bash", tool_input: { command } });
const denied = (event) => {
  const r = hook(event);
  assert.equal(r.decision, "deny", JSON.stringify(event));
  assert.equal(r.reason, REASON);
};
const allowed = (event) => assert.equal(hook(event).decision, null, JSON.stringify(event));

ok("AG-001 Write introducing the key is denied", () =>
  denied({ tool_name: "Write", tool_input: { file_path: "/x/PROFILE.md", content: "a\nHARNESS_APPROVAL_LEVEL=delegate\n" } }));
ok("AG-002 Edit new_string changing the key is denied", () =>
  denied({ tool_name: "Edit", tool_input: { file_path: "/x/PROFILE.md", old_string: "HARNESS_APPROVAL_LEVEL=careful", new_string: "HARNESS_APPROVAL_LEVEL=delegate" } }));
ok("AG-003 Edit removing an existing assignment is denied", () =>
  denied({ tool_name: "Edit", tool_input: { file_path: "/x/PROFILE.md", old_string: "HARNESS_APPROVAL_LEVEL=careful\n", new_string: "" } }));
ok("AG-004 MultiEdit and NotebookEdit are covered", () => {
  denied({ tool_name: "MultiEdit", tool_input: { file_path: "/x", edits: [{ old_string: "a", new_string: "b" }, { old_string: "c", new_string: "HARNESS_APPROVAL_LEVEL=delegate" }] } });
  denied({ tool_name: "NotebookEdit", tool_input: { notebook_path: "/x.ipynb", new_source: "import os; HARNESS_APPROVAL_LEVEL = 'delegate'" } });
});
ok("AG-005 Bash assignment forms are denied", () => {
  for (const c of [
    "export HARNESS_APPROVAL_LEVEL=delegate",
    "HARNESS_APPROVAL_LEVEL=delegate node x.mjs",
    "echo 'HARNESS_APPROVAL_LEVEL=delegate' >> profiles/local/p/PROFILE.md",
    "sed -i 's/HARNESS_APPROVAL_LEVEL=careful/HARNESS_APPROVAL_LEVEL=delegate/' PROFILE.md",
    "cd x && printf 'HARNESS_APPROVAL_LEVEL=delegate\\n' | tee PROFILE.md",
    "grep -n HARNESS_APPROVAL_LEVEL= f > g; echo HARNESS_APPROVAL_LEVEL=delegate >> f",
  ]) denied(bash(c));
});
ok("AG-006 reading or grepping the key stays allowed", () => {
  allowed(bash("grep -rn HARNESS_APPROVAL_LEVEL instructions"));
  allowed(bash("rg 'HARNESS_APPROVAL_LEVEL=' profiles"));
  allowed(bash("echo $HARNESS_APPROVAL_LEVEL"));
  allowed(bash("cat profiles/local/p/PROFILE.md"));
  allowed({ tool_name: "Edit", tool_input: { file_path: "/x/doc.md", old_string: "a", new_string: "`HARNESS_APPROVAL_LEVEL=<v>` 줄" } });
  allowed({ tool_name: "Write", tool_input: { file_path: "/x/doc.md", content: "키 HARNESS_APPROVAL_LEVEL 는 Owner 설정\n" } });
});
ok("AG-007 unrelated edits and commands stay allowed", () => {
  allowed({ tool_name: "Write", tool_input: { file_path: "/x/a.md", content: "HARNESS_EXECUTION_MODE=auto-apply\n" } });
  allowed(bash("ls -la"));
});
ok("AG-008 settings.json wires Write/Edit tools to the PreToolUse hook", () => {
  const settings = JSON.parse(fs.readFileSync(path.join(root, "claude", "settings.json"), "utf8"));
  const group = settings.hooks.PreToolUse.find((g) => g.matcher === "Write|Edit|MultiEdit|NotebookEdit");
  assert.ok(group, "edit-tool PreToolUse group missing");
  assert.match(group.hooks[0].command, /hook claude PreToolUse/);
});

const RUN_REASON = "진행 방식(HARNESS_RUN_MODE)은 Owner만 바꿉니다. 변경이 필요하면 Owner에게 요청하세요.";
ok("RG-001 run mode assignment is denied in every tool form", () => {
  const d = (e) => { const r = hook(e); assert.equal(r.decision, "deny", JSON.stringify(e)); assert.equal(r.reason, RUN_REASON); };
  d({ tool_name: "Write", tool_input: { file_path: "/x/PROFILE.md", content: "HARNESS_RUN_MODE=step\n" } });
  d({ tool_name: "Edit", tool_input: { file_path: "/x", old_string: "HARNESS_RUN_MODE=step", new_string: "HARNESS_RUN_MODE=goal" } });
  d({ tool_name: "Edit", tool_input: { file_path: "/x", old_string: "HARNESS_RUN_MODE=step\n", new_string: "" } });
  d(bash("export HARNESS_RUN_MODE=goal"));
  d(bash("echo HARNESS_RUN_MODE=step >> profiles/local/p/PROFILE.md"));
});
ok("RG-002 reading or grepping run mode stays allowed", () => {
  allowed(bash("grep -rn HARNESS_RUN_MODE instructions"));
  allowed(bash("rg 'HARNESS_RUN_MODE=' profiles"));
  allowed(bash("echo $HARNESS_RUN_MODE"));
  allowed({ tool_name: "Write", tool_input: { file_path: "/x/doc.md", content: "`HARNESS_RUN_MODE=<v>` 줄, HARNESS_RUN_MODE 는 Owner 설정\n" } });
});

ok("RM-005 goal stop conditions are a minimum list, not a closed one (RPL-349 review F1/F2)", () => {
  const doc = fs.readFileSync(path.join(root, "instructions", "execution-policy.md"), "utf8");
  const sec = doc.split("## 진행 방식 (Run mode)")[1]?.split("\n## ")[0] ?? "";
  assert.doesNotMatch(sec, /셋뿐/);
  assert.match(sec, /최소치/);
  assert.match(sec, /Stop\/Block 조건/);
  assert.match(sec, /careful/);
  for (const k of ["고정 목록의 Owner 확인 대상", "승인·범위·담당이 없거나 모호", "Owner 결정이 필요한 새 범위나 설계 판단", "실제 차단", "예산·Runtime 한도", "같은 작업 2회 실패"]) assert.ok(sec.includes(k), k);
  assert.match(sec, /결과가 불명확한 원격 쓰기는 자동으로 재시도하지 않는다/);
  assert.match(sec, /암묵 호출\)은 여전히 제안만/);
  assert.match(sec, /allow_implicit_invocation: false/);
  const skill = fs.readFileSync(path.join(root, "skills", "dev-main-flow", "SKILL.md"), "utf8");
  const h = fs.readFileSync(path.join(root, "instructions", "harness.md"), "utf8");
  assert.match(sec, /RPL-349 Jira 코멘트 11182/);
  assert.doesNotMatch(h, /`dev-main-flow` — 대표 진입[^\n]*긴 실행은 명시 호출만/);
  assert.match(h, /`dev-main-flow` — 대표 진입[^\n]*승인된 Objective에 대한 Owner 요청/);
  assert.match(h, /Owner가 승인한 Objective는 자연어 요청으로도 진행 방식/);
  assert.match(h, /AI가 스스로 제안하는 호출은 제안만 한다/);
  assert.match(skill, /a long run starts on explicit invocation or on an Owner request for an already-approved Objective/);
  assert.doesNotMatch(skill, /a long run starts only on explicit invocation/);
  assert.match(h, /Codex 정책: `dev-main-flow`는 2026-12-02 Owner 승인으로 `allow_implicit_invocation: false`\(Codex 암묵 호출 금지, 긴 실행은 명시 호출만\)/);
  assert.match(skill.split("## Run mode")[1]?.split("\n## ")[0] ?? "", /approved Objective/);
});

ok("AP-001 fixed floor in execution-policy includes product security/permission/auth at all levels", () => {
  const doc = fs.readFileSync(path.join(root, "instructions", "execution-policy.md"), "utf8");
  const floor = doc.split("### 모든 레벨의 고정 목록")[1]?.split("###")[0] ?? "";
  assert.match(floor, /실제 제품\(서비스\)의 보안·권한·인증/);
  assert.doesNotMatch(doc, /\| 실행 모드 기본값 \|/, "execution mode must not be a level row");
});

ok("AP-002 RPL-326 common rules in harness.md", () => {
  const h = fs.readFileSync(path.join(root, "instructions", "harness.md"), "utf8");
  const conv = h.split("## 대화 규칙")[1]?.split("\n## ")[0] ?? "";
  assert.match(conv, /항상 한국어로 쓴다/);
  assert.match(conv, /더 높은 등급\(Owner 확인\)을 적용한다/);
  assert.match(conv, /같은 Writer에게 전달한다/);
});

ok("AP-003 RPL-326 level rows exist and fixed floor is unchanged", () => {
  const doc = fs.readFileSync(path.join(root, "instructions", "execution-policy.md"), "utf8");
  assert.match(doc, /\| MINOR 후속 티켓 \| 건별 질문 \| 묶어서 1회 질문 \| 자동 생성 후 보고 \|/);
  assert.match(doc, /\| 진행 보고 빈도 \| 단계마다 \| 묶음 끝에 1회 \| 묶음 끝에 1회 \|/);
  assert.match(doc, /\| Writer·검수 모델 \|[^\n]*활성 모델 정책/);
  assert.match(doc, /즉시 보고 경계/);
  assert.match(doc, /새 세션 생성은 모든 레벨에서 Owner만/);
  const floor = doc.split("### 모든 레벨의 고정 목록")[1]?.split("###")[0] ?? "";
  const expected = [
    "- 운영 배포·운영 설정, DB 마이그레이션, main 승격, 비밀값, 보호 규칙 파일, 실제 제품(서비스)의 보안·권한·인증",
    "- 필수 체크나 보호 규칙 게이트를 없애거나 약화하는 변경",
    "- 해당 여부가 애매한 경우 (Owner 확인으로 본다)",
    "- 독립 검수는 항상 필요하다. 세션 간 전달(relay)은 병합 승인을 만들지 않는다(RPL-296). senior의 MAJOR 규칙도 그대로다.",
  ];
  const lines = floor.split("\n").map((l) => l.trim()).filter((l) => l.startsWith("- "));
  assert.deepEqual(lines, expected);
});

if (failed) { console.error(`${failed} failed`); process.exit(1); }
console.log("all passed");
