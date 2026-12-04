#!/usr/bin/env node
// RPL-161: Jira direct-create field guard. Offline fixtures only; never calls Jira.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const { evaluateJiraCreateGuard, jiraCreateGuardConfigPath } = await import(
  path.join(root, "scripts", "lib", "jira-create-field-guard.mjs")
);
const cli = path.join(root, "scripts", "oh-my-ai.mjs");

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "jira-create-guard-"));
process.on("exit", () => fs.rmSync(tmp, { recursive: true, force: true }));

const PRODUCT = { id: "customfield_10001", name: "Product (Target)" };
const COMPONENT = { id: "customfield_10002", name: "Component" };
const TOOL = "mcp__Atlassian_MCP__createJiraIssue";
const ENV_WITH_CONFIG = (name, data) => {
  const xdg = path.join(tmp, name);
  fs.mkdirSync(path.join(xdg, "oh-my-ai"), { recursive: true });
  fs.writeFileSync(path.join(xdg, "oh-my-ai", "jira-create-guard.json"), typeof data === "string" ? data : JSON.stringify(data));
  return { ...process.env, HOME: tmp, XDG_CONFIG_HOME: xdg };
};
const ENV_NO_CONFIG = { ...process.env, HOME: tmp, XDG_CONFIG_HOME: path.join(tmp, "empty-config") };
const CONFIG = {
  projects: {
    RPL: { required: [PRODUCT, COMPONENT], exempt_issue_types: ["하위 작업", "Sub-task", "Subtask"] },
  },
};
const ENV = ENV_WITH_CONFIG("cfg-valid", CONFIG);

const input = (overrides = {}, toolName = TOOL) => JSON.stringify({
  tool_name: toolName,
  tool_input: { cloudId: "x", projectKey: "RPL", issueTypeName: "Task", summary: "s", ...overrides },
});
const denied = (res) => res.output?.hookSpecificOutput?.permissionDecision === "deny";
const reasonOf = (res) => res.output?.hookSpecificOutput?.permissionDecisionReason ?? "";

// Shared assertion: a missing required field must be denied and named. Used for the real run
// and for the negative self-check, which must fail against an allow-all stub.
function checkMissingFieldBlocked(evaluate) {
  const res = evaluate(input({ additional_fields: { [PRODUCT.id]: { id: "10100" } } }));
  assert.ok(denied(res), "missing Component must be denied");
  assert.match(reasonOf(res), /Component/);
}

let passed = 0;
const failures = [];
function ok(id, fn) {
  try {
    fn();
    passed += 1;
    console.log(`passed: ${id}`);
  } catch (error) {
    failures.push(id);
    console.log(`FAILED: ${id}: ${String(error.message).split("\n")[0]}`);
  }
}

ok("JG-001 no config file is a no-op allow", () => {
  const res = evaluateJiraCreateGuard(input(), ENV_NO_CONFIG);
  assert.deepEqual(res, {});
});

ok("JG-002 unconfigured project is allowed", () => {
  const res = evaluateJiraCreateGuard(input({ projectKey: "OTHER" }), ENV);
  assert.deepEqual(res, {});
});

ok("JG-003 sub-task is exempt", () => {
  assert.deepEqual(evaluateJiraCreateGuard(input({ issueTypeName: "하위 작업" }), ENV), {});
  assert.deepEqual(evaluateJiraCreateGuard(input({ issueTypeName: "Sub-task" }), ENV), {});
  // The helper defaults issueTypeName to "Task"; drop it so issueType is the only key present.
  assert.deepEqual(evaluateJiraCreateGuard(input({ issueTypeName: undefined, issueType: "Subtask" }), ENV), {});
});

ok("JG-004 both fields present by id are allowed", () => {
  const res = evaluateJiraCreateGuard(input({
    additional_fields: { [PRODUCT.id]: { id: "10100" }, [COMPONENT.id]: [{ id: "10200" }] },
  }), ENV);
  assert.deepEqual(res, {});
});

ok("JG-005 both fields present by exact name are allowed", () => {
  const res = evaluateJiraCreateGuard(input({
    additional_fields: { [PRODUCT.name]: { value: "Core" }, [COMPONENT.name]: "Billing" },
  }), ENV);
  assert.deepEqual(res, {});
});

ok("JG-006 one missing field is denied and named", () => {
  checkMissingFieldBlocked((raw) => evaluateJiraCreateGuard(raw, ENV));
});

ok("JG-007 empty values are denied (object, string, null, array, blank)", () => {
  const empties = [{}, "", "   ", null, [], { id: "" }, [""], [{}], [{ id: " " }], { id: "", value: " ", name: "" }];
  for (const empty of empties) {
    const res = evaluateJiraCreateGuard(input({
      additional_fields: { [PRODUCT.id]: empty, [COMPONENT.id]: { id: "1" } },
    }), ENV);
    assert.ok(denied(res), `empty ${JSON.stringify(empty)} must be denied`);
    assert.match(reasonOf(res), /Product/);
  }
});

ok("JG-008 non-create tools are allowed even with no fields", () => {
  assert.deepEqual(evaluateJiraCreateGuard(input({}, "mcp__Atlassian_MCP__getJiraIssue"), ENV), {});
  assert.deepEqual(evaluateJiraCreateGuard(input({}, "mcp__x__createConfluenceContent"), ENV), {});
  assert.deepEqual(evaluateJiraCreateGuard(input({}, "createJiraIssue"), ENV), {});
});

ok("JG-009 malformed stdin is allowed with one warning", () => {
  const res = evaluateJiraCreateGuard("{not json", ENV);
  assert.equal(res.output, undefined);
  assert.match(res.warning, /fail-open/);
});

ok("JG-010 broken config is allowed with a warning (fail-open)", () => {
  const broken = ENV_WITH_CONFIG("cfg-broken", "{ bad json");
  const res = evaluateJiraCreateGuard(input(), broken);
  assert.equal(res.output, undefined);
  assert.match(res.warning, /fail-open/);
});

ok("JG-011 invalid config shape is allowed with a warning", () => {
  const shaped = ENV_WITH_CONFIG("cfg-shape", { projects: { RPL: { required: "Product" } } });
  const res = evaluateJiraCreateGuard(input(), shaped);
  assert.equal(res.output, undefined);
  assert.match(res.warning, /required/);
});

ok("JG-012 config path follows XDG_CONFIG_HOME and ignores relative values", () => {
  assert.equal(jiraCreateGuardConfigPath({ XDG_CONFIG_HOME: "/x/cfg", HOME: "/h" }), path.join("/x/cfg", "oh-my-ai", "jira-create-guard.json"));
  assert.equal(jiraCreateGuardConfigPath({ XDG_CONFIG_HOME: "rel", HOME: "/h" }), path.join("/h", ".config", "oh-my-ai", "jira-create-guard.json"));
});

ok("JG-013 CLI wiring: deny is printed as PreToolUse JSON with exit 0", () => {
  const res = spawnSync(process.execPath, [cli, "hook", "claude", "PreToolUse"], {
    input: input({ additional_fields: {} }),
    encoding: "utf8",
    env: ENV,
  });
  assert.equal(res.status, 0, res.stderr);
  const parsed = JSON.parse(res.stdout.trim());
  assert.equal(parsed.hookSpecificOutput.permissionDecision, "deny");
  assert.equal(parsed.hookSpecificOutput.hookEventName, "PreToolUse");
});

ok("JG-014 CLI wiring: malformed stdin allows with exit 0 and a stderr warning", () => {
  const res = spawnSync(process.execPath, [cli, "hook", "claude", "PreToolUse"], {
    input: "{not json",
    encoding: "utf8",
    env: ENV,
  });
  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.stdout.trim(), "");
  assert.match(res.stderr, /fail-open/);
});

ok("JG-015 settings template routes createJiraIssue to the PreToolUse dispatcher", () => {
  const settings = JSON.parse(fs.readFileSync(path.join(root, "claude", "settings.json"), "utf8"));
  const group = (settings.hooks.PreToolUse || []).find((g) => new RegExp(g.matcher).test(TOOL));
  assert.ok(group, "PreToolUse matcher must cover createJiraIssue");
  assert.match(group.hooks[0].command, /hook claude PreToolUse/);
});

// Negative self-check: an allow-all guard must fail the missing-field assertion.
ok("JG-016 negative self-check: allow-all guard fails the missing-field case", () => {
  let failed = false;
  try {
    checkMissingFieldBlocked(() => ({}));
  } catch (error) {
    failed = error instanceof assert.AssertionError;
  }
  assert.ok(failed, "missing-field assertion must fail when the guard allows everything");
});

ok("JG-017 conflicting issue types are not exempt, in either key order", () => {
  const sub = evaluateJiraCreateGuard(input({ issueTypeName: "Sub-task", issueType: "Task" }), ENV);
  assert.ok(denied(sub), "Sub-task + Task must not be exempt");
  assert.match(reasonOf(sub), /Product/);
  const reversed = evaluateJiraCreateGuard(input({ issueTypeName: "Task", issueType: "Subtask" }), ENV);
  assert.ok(denied(reversed), "Task + Subtask must not be exempt");
});

ok("JG-018 exempt only when all present issue types are one exempt type", () => {
  // Two different spellings of exempt types are two different values: not exempt.
  assert.ok(denied(evaluateJiraCreateGuard(input({ issueTypeName: "하위 작업", issueType: "Sub-task" }), ENV)));
  // The same exempt type on both keys (case-insensitive) stays exempt.
  assert.deepEqual(evaluateJiraCreateGuard(input({ issueTypeName: "sub-task", issueType: "SUB-TASK" }), ENV), {});
  // A blank key is not present, so the remaining exempt type decides.
  assert.deepEqual(evaluateJiraCreateGuard(input({ issueTypeName: "Subtask", issueType: "  " }), ENV), {});
});

ok("JG-019 containers without a valid entry are empty", () => {
  const emptyContainers = [{}, [], [{}], [""], [{ id: " " }], [null], [[]]];
  for (const container of emptyContainers) {
    const res = evaluateJiraCreateGuard(input({
      additional_fields: { [PRODUCT.id]: container, [COMPONENT.id]: { id: "1" } },
    }), ENV);
    assert.ok(denied(res), `container ${JSON.stringify(container)} must be denied`);
    assert.match(reasonOf(res), /Product/);
  }
});

ok("JG-020 a valid entry in name, value, or an array counts as filled", () => {
  const filled = [{ name: "Core" }, { value: "Core" }, ["Core"], [{}, { id: "10100" }], [{ id: "", name: "Core" }], 10100];
  for (const product of filled) {
    const res = evaluateJiraCreateGuard(input({
      additional_fields: { [PRODUCT.id]: product, [COMPONENT.id]: { id: "1" } },
    }), ENV);
    assert.deepEqual(res, {}, `product ${JSON.stringify(product)} must be allowed`);
  }
});

ok("JG-021 a bad project entry is skipped alone; other projects stay guarded", () => {
  const env = ENV_WITH_CONFIG("cfg-per-project", {
    projects: {
      RPL: CONFIG.projects.RPL,
      BADREQ: { required: "Product" },
      BADEXEMPT: { required: [PRODUCT], exempt_issue_types: "Sub-task" },
      BADFIELD: { required: [{}] },
    },
  });
  const rpl = evaluateJiraCreateGuard(input({ additional_fields: { [PRODUCT.id]: { id: "1" } } }), env);
  assert.ok(denied(rpl), "valid RPL with a missing Component must still be denied");
  assert.match(reasonOf(rpl), /Component/);
  for (const key of ["BADREQ", "BADEXEMPT", "BADFIELD"]) {
    assert.match(rpl.warning, new RegExp(key), `warning must name ${key}`);
  }
  const bad = evaluateJiraCreateGuard(input({ projectKey: "BADREQ" }), env);
  assert.equal(bad.output, undefined, "the bad project itself is skipped");
  assert.match(bad.warning, /BADREQ/);
  const complete = evaluateJiraCreateGuard(input({
    additional_fields: { [PRODUCT.id]: { id: "1" }, [COMPONENT.id]: { id: "2" } },
  }), env);
  assert.equal(complete.output, undefined);
  assert.match(complete.warning, /BADREQ/);
  // A file-level shape error still fails open for every project.
  const whole = ENV_WITH_CONFIG("cfg-whole", { projects: [] });
  const wholeRes = evaluateJiraCreateGuard(input(), whole);
  assert.equal(wholeRes.output, undefined);
  assert.match(wholeRes.warning, /fail-open/);
});

if (failures.length > 0) {
  console.error(`jira create field guard: ${failures.length} FAILED: ${failures.join(", ")}`);
  process.exit(1);
}
console.log(`jira create field guard: ${passed} PASS (offline fixtures; live Claude hook firing and real Jira create NOT_RUN)`);
