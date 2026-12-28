#!/usr/bin/env node
// RPL-401: 병합 가드 훅이 판정을 내지 못하면(시간 초과·비정상 종료) 도구 호출이 막혀야 한다.
// 훅이 죽으면 훅 안에서는 막을 수 없으므로 실행기의 onFailure=block 이 막는다. 이 시험은 그 설정이
// (1) 원본에 있고 (2) 훅 명령이 실패를 숨기지 않으며 (3) 이미 설치된 환경에도 배포되는지 본다.
// RPL-629: 실행 파일이 아예 없을 때 병합으로 볼 수 있는 호출만 막는지도 본다.
// 실행기가 실제로 막는지는 이 시험이 증명하지 않는다. 네트워크와 실제 홈 설정은 쓰지 않는다.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SOURCE = path.join(HERE, "..", "claude", "settings.json");
const INSTALLER = path.join(HERE, "merge-runtime-hooks.mjs");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "rpl401-failure-block-"));
const source = JSON.parse(fs.readFileSync(SOURCE, "utf8"));
const bashGroup = (settings) => settings.hooks.PreToolUse.find((group) => group.matcher.startsWith("^(Bash|"));

// 한 묶음이 실패해도 나머지를 끝까지 확인한다(수정 전/후 비교용).
const failures = [];
let passed = 0;
const check = (name, fn) => {
  try { fn(); passed++; console.log(`ok - ${name}`); } catch (error) { failures.push(name); console.log(`not ok - ${name}: ${String(error.message).split("\n")[0]}`); }
};

check("Bash 가드 훅은 실패하면 도구 호출을 막도록 등록돼 있다", () => {
  assert.equal(bashGroup(source).hooks.length, 1);
  assert.equal(bashGroup(source).hooks[0].onFailure, "block");
});

// 실행기는 0·2 가 아닌 종료코드를 실패로 본다. 훅 명령의 셸 분기가 가드의 죽음을 정상 종료로 바꾸면 안 된다.
for (const [name, body] of [["exit 1", "exit 1"], ["SIGKILL", "kill -9 $$"]]) {
  check(`가드 프로세스가 죽으면(${name}) 훅 명령도 실패로 끝난다`, () => {
    const home = fs.mkdtempSync(path.join(tmp, "home-"));
    fs.mkdirSync(path.join(home, ".local", "bin"), { recursive: true });
    fs.writeFileSync(path.join(home, ".local", "bin", "oh-my-ai"), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    const r = spawnSync("/bin/sh", ["-c", bashGroup(source).hooks[0].command], { input: "{}", encoding: "utf8", env: { ...process.env, HOME: home }, timeout: 10000 });
    assert.ok(r.status !== 0 && r.status !== 2, `종료코드 ${r.status}`);
    assert.equal(r.stdout, "");
  });
}

// RPL-629: 실행 파일이 없으면 실패가 아니라 정상 종료(0)였으므로 onFailure 로는 막지 못했다. 훅 명령이 직접 exit 2 로 막는다.
const OLD_COMMAND = 'if [ -x "$HOME/.local/bin/oh-my-ai" ]; then "$HOME/.local/bin/oh-my-ai" hook claude PreToolUse; else cat >/dev/null 2>&1 || :; fi';
const event = (command, extra = {}) => JSON.stringify({ session_id: "s", transcript_path: "/h/.claude/projects/p/s.jsonl", cwd: "/work/repo", hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command }, ...extra });
const emptyHome = () => fs.mkdtempSync(path.join(tmp, "home-"));
const homeWithBin = (place) => {
  const home = emptyHome();
  fs.mkdirSync(path.join(home, ".local", "bin"), { recursive: true });
  place(path.join(home, ".local", "bin", "oh-my-ai"));
  return home;
};
const runHook = (input, { home = emptyHome(), env = {}, ...options } = {}) =>
  spawnSync("/bin/sh", ["-c", bashGroup(source).hooks[0].command], { input, encoding: "utf8", env: { ...process.env, HOME: home, ...env }, timeout: 10000, ...options });
const assertBlocked = (r) => {
  assert.equal(r.status, 2, `종료코드 ${r.status}`);
  assert.equal(r.stdout, "");
  assert.match(r.stderr, /병합 가드 실행 파일.*make install-shared/);
};
const assertPassed = (r) => {
  assert.equal(r.status, 0, `종료코드 ${r.status}: ${r.stderr}`);
  assert.equal(r.stdout + r.stderr, "");
};

for (const command of [
  "gh pr merge 1 --rebase",
  "gh api -X PUT repos/o/r/pulls/1/merge -f merge_method=rebase",
  "gh api graphql -f query='mutation { MERGEPullRequest }'",
  "echo first\ngh pr merge 1",
  // 명령 안의 따옴표는 JSON 에서 \" 로 바뀐다. 경로 필드를 지우는 처리가 명령까지 지우면 안 된다.
  `echo '"cwd":"' && gh pr merge 1 && echo '"'`,
]) {
  check(`실행 파일이 없으면 병합 명령을 막는다: ${JSON.stringify(command)}`, () => assertBlocked(runHook(event(command))));
}
for (const command of ["ls -la", "git status", "make install-shared", "./setup.sh --install-shared", 'echo "한글"']) {
  check(`실행 파일이 없어도 일반 명령은 통과한다: ${command}`, () => assertPassed(runHook(event(command))));
}
check("작업 경로에 merge 가 있어도 일반 명령은 통과하고 병합 명령은 막는다", () => {
  const paths = { cwd: "/work/merge-fix", transcript_path: "/h/.claude/projects/-work-merge-fix/s.jsonl" };
  assertPassed(runHook(event("make install-shared", paths)));
  assertBlocked(runHook(event("gh pr merge 1", paths)));
});
check("실행 권한이 없거나 끊어진 링크여도 병합 명령을 막는다", () => {
  assertBlocked(runHook(event("gh pr merge 1"), { home: homeWithBin((file) => fs.writeFileSync(file, "#!/bin/sh\nexit 0\n", { mode: 0o644 })) }));
  assertBlocked(runHook(event("gh pr merge 1"), { home: homeWithBin((file) => fs.symlinkSync("/nonexistent/oh-my-ai", file)) }));
});
check("입력이 비었거나 읽지 못하거나 판정 도구가 없으면 막는다", () => {
  assertBlocked(runHook(""));
  const directory = fs.openSync(tmp, "r"); // 디렉터리는 표준 입력으로 읽을 수 없다
  assertBlocked(runHook(undefined, { stdio: [directory, "pipe", "pipe"] }));
  fs.closeSync(directory);
  assertBlocked(runHook(event("ls"), { env: { PATH: "/nonexistent" } }));
});
check("실행 파일이 있으면 입력·출력·종료코드를 그대로 전달한다", () => {
  for (const status of [0, 2]) {
    const home = homeWithBin((file) => fs.writeFileSync(file, `#!/bin/sh\necho "$*"\ncat\nexit ${status}\n`, { mode: 0o755 }));
    const input = event("gh pr merge 1");
    const r = runHook(input, { home });
    assert.equal(r.status, status);
    assert.equal(r.stdout, `hook claude PreToolUse\n${input}`);
    assert.equal(r.stderr, "");
  }
});
check("누락 시 차단은 Bash 가드 훅과 두 역할 Agent 가드 훅에만 있다", () => {
  const blocking = Object.values(source.hooks).flat().flatMap((group) => group.hooks).filter((hook) => /exit 2/.test(hook.command));
  assert.deepEqual(blocking, [source.hooks.PreToolUse.find((group) => group.matcher === "^(Agent|Task)$").hooks[0], bashGroup(source).hooks[0]]);
});

const installer = (mode, target) => {
  const r = spawnSync(process.execPath, [INSTALLER, "--mode", mode, "--runtime", "claude", "--source", SOURCE, "--target", target], { encoding: "utf8", timeout: 20000 });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
};
const userHook = { type: "command", command: "echo user-hook", timeout: 3, onFailure: "continue" };
const cases = [
  ["제한 시간만 다른 설치본", (hook) => { hook.timeout = 5; }],
  ["실패 시 동작만 없는 설치본", (hook) => { delete hook.onFailure; }],
  ["실패 시 동작을 continue 로 둔 설치본", (hook) => { hook.onFailure = "continue"; }],
  ["누락 시 통과시키던 옛 명령의 설치본(RPL-629)", (hook) => { hook.command = OLD_COMMAND; }],
  ["옛 명령이 중복 등록된 설치본(RPL-629)", (hook, group) => { group.hooks.push({ ...hook, command: OLD_COMMAND }); }],
];
for (const [index, [name, change]] of cases.entries()) {
  check(`${name}에 원본 값을 배포하고 사용자 훅은 그대로 둔다`, () => {
    const target = path.join(tmp, `target-${index}.json`);
    const installed = structuredClone(source);
    change(bashGroup(installed).hooks[0], bashGroup(installed));
    bashGroup(installed).hooks.push(userHook);
    installed.theme = "user-theme";
    fs.writeFileSync(target, JSON.stringify(installed));

    assert.equal(installer("check", target), "incomplete");
    installer("merge", target);
    const merged = JSON.parse(fs.readFileSync(target, "utf8"));
    assert.equal(bashGroup(merged).hooks[0].command, bashGroup(source).hooks[0].command);
    assert.equal(bashGroup(merged).hooks[0].timeout, 15);
    assert.equal(bashGroup(merged).hooks[0].onFailure, "block");
    assert.deepEqual(bashGroup(merged).hooks[1], userHook);
    assert.equal(bashGroup(merged).hooks.length, 2);
    assert.equal(merged.theme, "user-theme");
    assert.equal(installer("check", target), "ready");

    const once = fs.readFileSync(target, "utf8");
    installer("merge", target);
    assert.equal(fs.readFileSync(target, "utf8"), once, "두 번째 설치는 파일을 바꾸지 않아야 한다");
  });
}

check("옛 matcher 와 옛 명령의 설치본도 새 훅 하나로 바꾸고 사용자 훅은 남긴다(RPL-629)", () => {
  const target = path.join(tmp, "target-old-matcher.json");
  const installed = structuredClone(source);
  const group = bashGroup(installed);
  group.matcher = group.matcher.replace("|addOrEditJiraIssueComment", "");
  group.hooks = [{ type: "command", command: OLD_COMMAND, timeout: 5 }, userHook];
  fs.writeFileSync(target, JSON.stringify(installed));
  installer("merge", target);
  const hooks = JSON.parse(fs.readFileSync(target, "utf8")).hooks.PreToolUse.filter((item) => /Bash/.test(item.matcher)).flatMap((item) => item.hooks);
  assert.deepEqual(hooks, [userHook, bashGroup(source).hooks[0]]);
  assert.equal(installer("check", target), "ready");
});
check("사용자가 고친 가드 훅은 덮어쓰지 않고 충돌로 남긴다", () => {
  const target = path.join(tmp, "target-customised.json");
  const installed = structuredClone(source);
  bashGroup(installed).hooks[0].command += "; echo mine";
  const before = JSON.stringify(installed);
  fs.writeFileSync(target, before);
  const r = spawnSync(process.execPath, [INSTALLER, "--mode", "merge", "--runtime", "claude", "--source", SOURCE, "--target", target], { encoding: "utf8", timeout: 20000 });
  assert.equal(r.status, 1);
  assert.equal(fs.readFileSync(target, "utf8"), before);
});

// RPL-142: 작성·검수 Agent 모델 가드 훅(matcher ^(Agent|Task)$)도 같은 설치 규칙을 따른다. 설치는 한 번만 되고 재설치는 중복을 만들지 않는다.
const agentGroups = (settings) => settings.hooks.PreToolUse.filter((group) => group.matcher === "^(Agent|Task)$");
const agentGroupsOf = agentGroups;
// 옛 설치본(이전 커밋의 wrapper 명령): 실행 파일 없을 때의 검사가 없는 형태.
const legacyCommand = (command) => command.slice(0, command.indexOf("; else ")) + "; else cat >/dev/null 2>&1 || :; fi";
check("Agent 모델 가드 훅은 원본에 한 번만 있고 PreToolUse 명령으로 판정을 호출한다", () => {
  const groups = agentGroups(source);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].hooks.length, 1);
  assert.match(groups[0].hooks[0].command, /hook claude PreToolUse/);
  assert.equal(groups[0].hooks[0].timeout, 15);
  assert.equal(groups[0].hooks[0].onFailure, "block");
});
check("Agent 모델 가드 훅: 설치 전 설치본에 넣고 재설치해도 중복이 없다", () => {
  const target = path.join(tmp, "agent-guard-fresh.json");
  fs.writeFileSync(target, JSON.stringify({ theme: "user-theme" }));
  assert.equal(installer("check", target), "incomplete");
  installer("merge", target);
  const merged = JSON.parse(fs.readFileSync(target, "utf8"));
  assert.equal(agentGroups(merged).length, 1);
  assert.equal(merged.theme, "user-theme");
  assert.equal(installer("check", target), "ready");
  const once = fs.readFileSync(target, "utf8");
  installer("merge", target);
  assert.equal(fs.readFileSync(target, "utf8"), once, "재설치는 파일을 바꾸지 않아야 한다");
  assert.equal(agentGroups(JSON.parse(fs.readFileSync(target, "utf8"))).length, 1);
});
check("Agent 모델 가드 훅: 옛 설치본(가드 그룹 없음)에 추가하고 사용자 Agent 훅은 남긴다", () => {
  const target = path.join(tmp, "agent-guard-old.json");
  const old = structuredClone(source);
  old.hooks.PreToolUse = old.hooks.PreToolUse.filter((group) => group.matcher !== "^(Agent|Task)$");
  const userAgentHook = { type: "command", command: "echo user-agent-hook", timeout: 2 };
  old.hooks.PreToolUse.push({ matcher: "^Agent$", hooks: [userAgentHook] });
  fs.writeFileSync(target, JSON.stringify(old));
  installer("merge", target);
  const merged = JSON.parse(fs.readFileSync(target, "utf8"));
  assert.equal(agentGroups(merged).length, 1);
  assert.deepEqual(merged.hooks.PreToolUse.find((group) => group.matcher === "^Agent$").hooks, [userAgentHook]);
  assert.equal(installer("check", target), "ready");
});

// RPL-142 검수 지적(MAJOR-2): 작성·검수 Agent 가드 훅도 Bash 가드와 같은 실패 처리를 받는다.
const agentHook = () => agentGroupsOf(source)[0].hooks[0];
const runAgentHook = (home, input) => spawnSync("/bin/sh", ["-c", agentHook().command], { input, encoding: "utf8", env: { PATH: process.env.PATH, HOME: home }, timeout: 10000 });
check("Agent 가드 훅은 시작 실패 시 막고(onFailure block) 제한 시간 15초를 쓴다", () => {
  assert.equal(agentHook().onFailure, "block");
  assert.equal(agentHook().timeout, 15);
});
check("Agent 가드 훅: 실행 파일이 종료 코드 1로 실패하면 실패로 끝난다", () => {
  const home = fs.mkdtempSync(path.join(tmp, "agent-home-"));
  fs.mkdirSync(path.join(home, ".local", "bin"), { recursive: true });
  fs.writeFileSync(path.join(home, ".local", "bin", "oh-my-ai"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  const r = runAgentHook(home, JSON.stringify({ tool_name: "Agent", tool_input: { subagent_type: "harness-writer" } }));
  assert.notEqual(r.status, 0);
});
check("Agent 가드 훅: 실행 파일이 없으면 두 역할 Agent 입력만 exit 2로 막는다(변형 포함)", () => {
  const home = fs.mkdtempSync(path.join(tmp, "agent-nobin-"));
  for (const name of ["harness-writer", "Harness Writer", "independent_reviewer", "oh-my-ai:Independent-Reviewer:", "harness\u200Bwriter"]) {
    const r = runAgentHook(home, JSON.stringify({ tool_name: "Agent", tool_input: { subagent_type: name, model: "x", effort: "high" } }));
    assert.equal(r.status, 2, `${name}: status ${r.status}`);
    assert.match(r.stderr, /가드/);
  }
  for (const input of [
    JSON.stringify({ tool_name: "Agent", tool_input: { subagent_type: "general-purpose", prompt: "harness-writer" } }),
    JSON.stringify({ tool_name: "Agent", tool_input: { subagent_type: "independent-reviewer-helper" } }),
    JSON.stringify({ tool_name: "Bash", tool_input: { command: "echo harness-writer" } }),
    "",
  ]) {
    const r = runAgentHook(home, input);
    assert.equal(r.status, 0, `통과해야 함: ${input.slice(0, 60)} status ${r.status}`);
  }
});
check("Agent 가드 훅: 옛 형태(검사 없는 wrapper, timeout 5)가 설치돼 있으면 새 형태로 바꾸고 재설치는 중복을 만들지 않는다", () => {
  const target = path.join(tmp, "agent-guard-legacy.json");
  const legacy = structuredClone(source);
  const legacyGroup = agentGroupsOf(legacy)[0];
  legacyGroup.hooks[0] = { type: "command", command: legacyCommand(agentHook().command), timeout: 5 };
  fs.writeFileSync(target, JSON.stringify(legacy));
  assert.equal(installer("check", target), "incomplete");
  installer("merge", target);
  const merged = JSON.parse(fs.readFileSync(target, "utf8"));
  assert.equal(agentGroupsOf(merged).length, 1);
  assert.equal(agentGroupsOf(merged)[0].hooks.length, 1);
  assert.equal(agentGroupsOf(merged)[0].hooks[0].command, agentHook().command);
  assert.equal(agentGroupsOf(merged)[0].hooks[0].timeout, 15);
  assert.equal(agentGroupsOf(merged)[0].hooks[0].onFailure, "block");
  assert.equal(installer("check", target), "ready");
  const once = fs.readFileSync(target, "utf8");
  installer("merge", target);
  assert.equal(fs.readFileSync(target, "utf8"), once);
});
check("Bash 가드 항목은 이번 변경으로 바뀌지 않는다(matcher·명령·timeout 15·block)", () => {
  assert.match(bashGroup(source).matcher, /^\^\(Bash\|/);
  assert.equal(bashGroup(source).hooks.length, 1);
  assert.equal(bashGroup(source).hooks[0].timeout, 15);
  assert.equal(bashGroup(source).hooks[0].onFailure, "block");
});

fs.rmSync(tmp, { recursive: true, force: true });
assert.deepEqual(failures, [], `RPL-401 실패 ${failures.length}건`);
console.log(`all ${passed} groups passed`);
