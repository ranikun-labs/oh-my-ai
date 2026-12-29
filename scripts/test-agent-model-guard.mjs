#!/usr/bin/env node
// RPL-142: 작성·검수 Agent 모델 가드 시험. 가짜 정책 fixture와 임시 HOME만 쓴다. 실제 $HOME·XDG 설정은 읽지 않는다.
// 모든 환경은 명시적으로 넘긴다(process.env 상속 없음, 승인 SHA 환경 변수 포함).
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { denyMessage, evaluateAgentModelGuard, subagentRoleOf } from "./lib/agent-model-guard.mjs";
import { askEnvelopeProblem } from "./lib/merge-boundary-guard.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const ENTRY = path.join(here, "oh-my-ai.mjs");
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "rpl142-agent-guard-"));

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
const PATH_ENV = process.env.PATH;
const TUP = (model, effort) => ({ provider: "anthropic", model, effort, mode: "standard" });
const MODEL_FLAGS = { low: true, medium: true, high: true, xhigh: false, max: false };

// 정책 fixture. 실제 역할·모델 값과 무관한 가짜 ID만 쓴다.
function policyOf(overrides = {}) {
  return {
    schema_version: 1,
    policy_version: "fixture-v1",
    previous_version: null,
    status: "ACTIVE",
    approved_by: "fixture-owner",
    approved_at: "2026-12-01T00:00:00Z",
    models: [
      { provider: "anthropic", family: "opus", version: "5-5", id: "claude-fx-opus-new", enabled: true, efforts: { ...MODEL_FLAGS }, modes: { standard: true, fast: false } },
      { provider: "anthropic", family: "opus", version: "4-6", id: "claude-fx-opus-old", enabled: true, efforts: { ...MODEL_FLAGS }, modes: { standard: true, fast: false } },
      { provider: "anthropic", family: "haiku", version: "5-5", id: "claude-fx-haiku", enabled: true, efforts: { ...MODEL_FLAGS }, modes: { standard: true, fast: false } },
      { provider: "anthropic", family: "fable", version: "2", id: "claude-fx-fable-a", enabled: true, efforts: { ...MODEL_FLAGS }, modes: { standard: true, fast: false } },
      { provider: "anthropic", family: "fable", version: "2", id: "claude-fx-fable-b", enabled: true, efforts: { ...MODEL_FLAGS }, modes: { standard: true, fast: false } },
      { provider: "anthropic", family: "opus", version: "9-9", id: "claude-fx-disabled", enabled: false, efforts: { ...MODEL_FLAGS }, modes: { standard: true, fast: false } },
    ],
    roles: {
      writer: {
        allowed: [TUP("claude-fx-opus-new", "high"), TUP("claude-fx-haiku", "low"), TUP("claude-fx-opus-old", "medium")],
        default: [{ runtime: "*", risk: "*", provider: "anthropic", model: "claude-fx-opus-new", effort: "high", mode: "standard" }],
      },
      reviewer: {
        allowed: [TUP("claude-fx-opus-new", "medium"), TUP("claude-fx-haiku", "low"), TUP("claude-fx-opus-old", "medium")],
        default: [],
      },
    },
    // claude-fx-haiku는 검수 등급에만 있고, claude-fx-opus-old는 허용 목록에만 있다(건별 승인 대상).
    review_grades: { standard: [{ provider: "anthropic", model: "claude-fx-haiku", effort: "low" }] },
    cost_limits: {},
    substitutions: [],
    evaluation_ref: "fixture-eval",
    ...overrides,
  };
}

const CAPS = {
  anthropic: {
    models: ["claude-fx-opus-new", "claude-fx-opus-old", "claude-fx-haiku", "claude-fx-fable-a", "claude-fx-fable-b", "claude-fx-disabled"],
    efforts: ["low", "medium", "high", "xhigh", "max"],
    modes: ["standard", "fast"],
    by_model: {
      "claude-fx-opus-new": { efforts: ["low", "medium", "high"], modes: ["standard"] },
      "claude-fx-opus-old": { efforts: ["low", "medium", "high"], modes: ["standard"] },
      "claude-fx-haiku": { efforts: ["low", "medium", "high"], modes: ["standard"] },
      "claude-fx-fable-a": { efforts: ["low"], modes: ["standard"] },
      "claude-fx-fable-b": { efforts: ["low"], modes: ["standard"] },
      "claude-fx-disabled": { efforts: ["low"], modes: ["standard"] },
    },
  },
};

let caseNo = 0;
function home(name) {
  caseNo += 1;
  const dir = path.join(sandbox, `${String(caseNo).padStart(2, "0")}-${name}`);
  fs.mkdirSync(path.join(dir, ".config", "oh-my-ai"), { recursive: true });
  return dir;
}
const policyDir = dir => path.join(dir, ".config", "oh-my-ai");
const writePolicy = (dir, obj) => {
  const text = typeof obj === "string" ? obj : JSON.stringify(obj, null, 2) + "\n";
  fs.writeFileSync(path.join(policyDir(dir), "model-policy.json"), text);
  return text;
};
const writeCaps = dir => fs.writeFileSync(path.join(policyDir(dir), "runtime-capabilities.json"), JSON.stringify(CAPS, null, 2));
const writeRecord = (dir, commit, text) => fs.writeFileSync(path.join(policyDir(dir), "policy-install.json"), JSON.stringify({
  schema_version: 1,
  commit,
  file: "fixture",
  policy_sha256: createHash("sha256").update(text).digest("hex"),
}));

// 발효된 정책 한 벌: 정책 파일, 설치 기록(승인 SHA와 같음), 설치된 capabilities.
function activeHome(name, { policy = policyOf(), commit = SHA_A } = {}) {
  const dir = home(name);
  const text = writePolicy(dir, policy);
  writeCaps(dir);
  writeRecord(dir, commit, text);
  return dir;
}
const envOf = (dir, extra = {}) => ({ HOME: dir, PATH: PATH_ENV, OH_MY_AI_POLICY_APPROVED_SHA: SHA_A, ...extra });
const call = (subagent_type, input = {}, tool = "Agent") => ({ tool_name: tool, tool_input: { subagent_type, ...input } });
const WRITER = "harness-writer";
const REVIEWER = "independent-reviewer";
const OK_WRITER = { model: "claude-fx-opus-new", effort: "high" };

const failures = [];
let passed = 0;
function check(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`ok - ${name}`);
  } catch (error) {
    failures.push(name);
    console.log(`not ok - ${name}: ${String(error.message).split("\n")[0]}`);
  }
}
const reasonCode = out => {
  assert.ok(out, "expected a deny output");
  assert.equal(out.hookSpecificOutput.permissionDecision, "deny");
  const m = /코드: ([A-Z_]+)\)/.exec(out.hookSpecificOutput.permissionDecisionReason);
  assert.ok(m, "deny reason must carry a code");
  return m[1];
};
const judge = (dir, subagent, input, extraEnv = {}, options = {}) => evaluateAgentModelGuard(call(subagent, input), envOf(dir, extraEnv), options);

// ---------- 판정 ----------
check("허용: 발효 정책 안의 writer 모델·강도는 통과한다", () => {
  const dir = activeHome("allow");
  assert.equal(judge(dir, WRITER, OK_WRITER), null);
});
check("허용: reviewer도 정책 안의 조합이면 통과한다", () => {
  const dir = activeHome("allow-reviewer");
  assert.equal(judge(dir, REVIEWER, { model: "claude-fx-opus-new", effort: "medium" }), null);
});
check("강도 위반: 정책이 끈 강도(xhigh)는 거부한다", () => {
  const dir = activeHome("effort");
  assert.equal(reasonCode(judge(dir, WRITER, { model: "claude-fx-opus-new", effort: "xhigh" })), "EFFORT_DISABLED");
});
check("모델 위반: 목록에 없는 모델 ID는 거부한다", () => {
  const dir = activeHome("unlisted");
  assert.equal(reasonCode(judge(dir, WRITER, { model: "claude-fx-unlisted", effort: "high" })), "UNKNOWN_MODEL");
});
check("모델 위반: 끈 모델은 거부한다", () => {
  const dir = activeHome("disabled");
  assert.equal(reasonCode(judge(dir, WRITER, { model: "claude-fx-disabled", effort: "low" })), "MODEL_DISABLED");
});
check("모델 없음: model이 없으면 거부한다", () => {
  const dir = activeHome("no-model");
  assert.equal(reasonCode(judge(dir, WRITER, { effort: "high" })), "MODEL_MISSING");
});
check("강도 없음: effort가 없으면 거부한다", () => {
  const dir = activeHome("no-effort");
  assert.equal(reasonCode(judge(dir, WRITER, { model: "claude-fx-opus-new" })), "EFFORT_MISSING");
});
check("inherit: model이 inherit이면 거부한다", () => {
  const dir = activeHome("inherit-model");
  assert.equal(reasonCode(judge(dir, WRITER, { model: "inherit", effort: "high" })), "MODEL_INHERIT");
});
check("inherit: effort가 inherit이면 거부한다", () => {
  const dir = activeHome("inherit-effort");
  assert.equal(reasonCode(judge(dir, WRITER, { model: "claude-fx-opus-new", effort: "inherit" })), "EFFORT_INHERIT");
});
check("별칭 해석: 별칭은 정책의 같은 family 최신 version으로 풀린다", () => {
  const dir = activeHome("alias");
  assert.equal(judge(dir, WRITER, { model: "opus", effort: "high" }), null);
  // opus는 최신 5-5(허용 목록: high)로 풀린다. medium 조합은 허용 목록 밖이라 거부된다.
  assert.equal(reasonCode(judge(dir, WRITER, { model: "opus", effort: "medium" })), "ROLE_NOT_ALLOWED");
});
check("별칭 환경 변수: ANTHROPIC_DEFAULT_<이름>_MODEL 값이 우선한다", () => {
  const dir = activeHome("alias-env");
  assert.equal(judge(dir, WRITER, { model: "haiku", effort: "low" }, { ANTHROPIC_DEFAULT_HAIKU_MODEL: "claude-fx-haiku" }), null);
  assert.equal(reasonCode(judge(dir, WRITER, { model: "opus", effort: "high" }, { ANTHROPIC_DEFAULT_OPUS_MODEL: "claude-fx-opus-old" })), "ROLE_NOT_ALLOWED");
});
check("별칭 환경 변수가 inherit이면 거부한다", () => {
  const dir = activeHome("alias-env-inherit");
  assert.equal(reasonCode(judge(dir, WRITER, { model: "opus", effort: "high" }, { ANTHROPIC_DEFAULT_OPUS_MODEL: "inherit" })), "MODEL_INHERIT");
});
check("풀 수 없는 별칭: 정책에 같은 family 모델이 없으면 거부한다", () => {
  const dir = activeHome("alias-unresolved");
  assert.equal(reasonCode(judge(dir, WRITER, { model: "sonnet", effort: "high" })), "MODEL_ALIAS_UNRESOLVED");
  assert.equal(reasonCode(judge(dir, WRITER, { model: "claude", effort: "high" })), "MODEL_ALIAS_UNRESOLVED");
});
check("풀 수 없는 별칭: 같은 최고 version이 둘이면 하나로 정할 수 없어 거부한다", () => {
  const dir = activeHome("alias-ambiguous");
  assert.equal(reasonCode(judge(dir, WRITER, { model: "fable", effort: "low" })), "MODEL_ALIAS_AMBIGUOUS");
});
check("정책 없음(미사용): 정책 파일·승인 SHA·설치 기록이 모두 없으면 통과한다", () => {
  const dir = home("unused");
  const env = { HOME: dir, PATH: PATH_ENV };
  assert.equal(evaluateAgentModelGuard(call(WRITER, { model: "x", effort: "y" }), env), null);
});
check("정책 없음(설정됨): 승인 SHA가 있는데 정책 파일이 없으면 거부한다", () => {
  const dir = home("configured-missing");
  assert.equal(reasonCode(judge(dir, WRITER, OK_WRITER)), "POLICY_MISSING");
});
check("정책 없음(설정됨): 설치 기록만 남고 정책 파일이 없어도 거부한다", () => {
  const dir = home("record-missing");
  writeRecord(dir, SHA_A, "x");
  const env = { HOME: dir, PATH: PATH_ENV };
  assert.equal(reasonCode(evaluateAgentModelGuard(call(WRITER, OK_WRITER), env)), "POLICY_MISSING");
});
check("깨진 정책: JSON이 깨졌으면 거부한다", () => {
  const dir = home("broken");
  writePolicy(dir, "{ not json");
  assert.equal(reasonCode(judge(dir, WRITER, OK_WRITER)), "POLICY_INVALID");
});
check("DRAFT: 승인되지 않은 정책은 거부한다", () => {
  const dir = home("draft");
  writePolicy(dir, policyOf({ status: "DRAFT", approved_by: undefined, approved_at: undefined }));
  writeCaps(dir);
  assert.equal(reasonCode(judge(dir, WRITER, OK_WRITER)), "POLICY_NOT_APPROVED");
});
check("drift: 설치 커밋과 승인 SHA가 다르면 거부한다", () => {
  const dir = activeHome("drift", { commit: SHA_B });
  assert.equal(reasonCode(judge(dir, WRITER, OK_WRITER)), "APPROVAL_DRIFT");
});
check("drift 판정 불가: 설치 기록이 없으면 설정된 정책을 거부한다(fail-closed)", () => {
  const dir = home("no-record");
  writePolicy(dir, policyOf());
  writeCaps(dir);
  assert.equal(reasonCode(judge(dir, WRITER, OK_WRITER)), "APPROVAL_UNKNOWN");
});
check("capabilities 없음: 설치된 실행 환경 정보가 없으면 resolver가 거부한다", () => {
  const dir = home("no-caps");
  const text = writePolicy(dir, policyOf());
  writeRecord(dir, SHA_A, text);
  assert.equal(reasonCode(judge(dir, WRITER, OK_WRITER)), "RUNTIME_UNSUPPORTED");
});
check("역할 없음: writer 허용 목록 밖의 reviewer 조합은 거부한다", () => {
  const dir = activeHome("reviewer-outside");
  assert.equal(reasonCode(judge(dir, REVIEWER, { model: "claude-fx-opus-new", effort: "high" })), "ROLE_NOT_ALLOWED");
});

// ---------- 역할 식별 ----------
check("다른 Agent는 통과한다(정책을 읽지 않는다)", () => {
  let loads = 0;
  const load = () => { loads += 1; throw new Error("must not be read"); };
  const out = evaluateAgentModelGuard(call("general-purpose", { model: "opus" }), { HOME: home("other") }, { load });
  assert.equal(out, null);
  assert.equal(loads, 0);
});
check("다른 Agent: subagent_type이 없으면 통과한다", () => {
  assert.equal(evaluateAgentModelGuard({ tool_name: "Agent", tool_input: { prompt: "x" } }, { HOME: home("no-type") }), null);
});
check("콜론 접두사·공백·대소문자로 빠져나가지 못한다", () => {
  const dir = activeHome("normalise");
  const bad = { model: "claude-fx-opus-new", effort: "xhigh" };
  for (const name of ["oh-my-ai:harness-writer", "  Harness-Writer  ", "ns:Oh:HARNESS-WRITER", " oh-my-ai: independent-reviewer "]) {
    const role = subagentRoleOf("Agent", { subagent_type: name });
    assert.ok(role === "writer" || role === "reviewer", `${name} must map to a role`);
    assert.equal(reasonCode(evaluateAgentModelGuard(call(name, bad), envOf(dir))), "EFFORT_DISABLED", name);
  }
});
check("옛 이름 Task도 같은 판정을 받는다", () => {
  const dir = activeHome("task-name");
  assert.equal(reasonCode(evaluateAgentModelGuard(call(WRITER, { model: "claude-fx-opus-new", effort: "xhigh" }, "Task"), envOf(dir))), "EFFORT_DISABLED");
});
check("Agent·Task가 아닌 도구는 역할 이름이 있어도 통과한다", () => {
  const dir = activeHome("other-tool");
  assert.equal(evaluateAgentModelGuard(call(WRITER, { model: "x", effort: "xhigh" }, "Bash"), envOf(dir)), null);
});

// ---------- 예외 ----------
check("판정 예외: 역할 Agent의 판정이 던지면 거부한다", () => {
  const dir = home("throws");
  const load = () => { throw new Error("fixture failure"); };
  const out = evaluateAgentModelGuard(call(REVIEWER, OK_WRITER), envOf(dir), { load });
  assert.equal(reasonCode(out), "GUARD_ERROR");
});
check("판정 예외: 다른 Agent의 판정이 던져도 통과한다", () => {
  const dir = home("throws-other");
  const load = () => { throw new Error("fixture failure"); };
  assert.equal(evaluateAgentModelGuard(call("general-purpose", OK_WRITER), envOf(dir), { load }), null);
});
check("판정 예외: 입력이 비정상(null·숫자 tool_input)이어도 던지지 않는다", () => {
  assert.equal(evaluateAgentModelGuard(null, {}), null);
  assert.equal(evaluateAgentModelGuard({ tool_name: "Agent", tool_input: 5 }, { HOME: home("weird") }), null);
});

// ---------- RPL-142 검수 지적(MAJOR-1·MINOR-1·NOTE-1) ----------
check("이름 변형: 대소문자·구분자·제로폭·U+2010·끝 콜론·플러그인 접두어도 같은 역할이다", () => {
  const variants = [
    "Independent Reviewer", "independent_reviewer", "independentReviewer", "INDEPENDENT-REVIEWER",
    "Harness Writer", "harness_writer", "harness\u200Bwriter", "harness\u2010writer", "harness\uFEFFwriter",
    "harness-writer:", "oh-my-ai:harness-writer", "plugin:ns:Independent Reviewer", "ｈａｒｎｅｓｓ-writer",
  ];
  const dir = activeHome("name-variants");
  for (const name of variants) {
    const role = subagentRoleOf("Agent", { subagent_type: name });
    assert.ok(role === "writer" || role === "reviewer", `${JSON.stringify(name)} must map to a role`);
    assert.equal(reasonCode(evaluateAgentModelGuard(call(name, { model: "claude-fx-opus-new", effort: "xhigh" }), envOf(dir))), "EFFORT_DISABLED", JSON.stringify(name));
  }
});
check("이름 변형: 이름이 비슷하지만 다른 Agent는 통과한다", () => {
  const dir = activeHome("name-near");
  for (const name of ["independent-reviewer-helper", "harness-writer-helper", "harness-writers", "general-purpose", "oh-my-ai:harness-writer-old"]) {
    assert.equal(evaluateAgentModelGuard(call(name, { model: "claude-fx-opus-new", effort: "xhigh" }), envOf(dir)), null, name);
  }
});
check("강제 모델: CLAUDE_CODE_SUBAGENT_MODEL_FORCE가 켜져 있으면 두 역할을 거부한다", () => {
  const dir = activeHome("forced");
  assert.equal(reasonCode(judge(dir, WRITER, OK_WRITER, { CLAUDE_CODE_SUBAGENT_MODEL_FORCE: "1" })), "SUBAGENT_MODEL_FORCED");
  assert.equal(reasonCode(judge(dir, REVIEWER, { model: "claude-fx-opus-new", effort: "medium" }, { CLAUDE_CODE_SUBAGENT_MODEL_FORCE: "true" })), "SUBAGENT_MODEL_FORCED");
});
check("강제 모델: 끈 값(0·false)이면 막지 않고, 다른 Agent는 막지 않는다", () => {
  const dir = activeHome("forced-off");
  assert.equal(judge(dir, WRITER, OK_WRITER, { CLAUDE_CODE_SUBAGENT_MODEL_FORCE: "0" }), null);
  assert.equal(judge(dir, WRITER, OK_WRITER, { CLAUDE_CODE_SUBAGENT_MODEL_FORCE: "false" }), null);
  assert.equal(evaluateAgentModelGuard(call("general-purpose", OK_WRITER), envOf(dir, { CLAUDE_CODE_SUBAGENT_MODEL_FORCE: "1" })), null);
});
check("신뢰 출처 설정(NOTE-1): OH_MY_AI_POLICY_TRUSTED_SOURCE만 있고 정책·SHA·설치 기록이 없으면 설정됨으로 보고 거부한다", () => {
  const dir = home("trusted-only");
  const env = { HOME: dir, PATH: PATH_ENV, OH_MY_AI_POLICY_TRUSTED_SOURCE: "host.example.invalid/acme/policy@dev" };
  assert.equal(reasonCode(evaluateAgentModelGuard(call(WRITER, OK_WRITER), env)), "POLICY_MISSING");
});
check("effort 안내: EFFORT_MISSING 사유에 Agent effort 입력의 최소 Claude Code 버전을 적는다", () => {
  assert.match(denyMessage("writer", "EFFORT_MISSING"), /2\.1\.292/);
});

// ---------- 사유별 해결 안내 ----------
check("사유별 안내: 정책 상태 문제는 model·effort 지정이 아니라 상태 확인을 안내한다", () => {
  const codes = ["POLICY_MISSING", "POLICY_INVALID", "POLICY_NOT_APPROVED", "APPROVAL_DRIFT", "APPROVAL_UNKNOWN", "RUNTIME_CAPABILITIES_INVALID"];
  for (const code of codes) {
    const text = denyMessage("writer", code);
    assert.match(text, /ohmyai models status/, code);
    assert.match(text, /정책 저장소/, code);
    assert.match(text, /새 세션/, code);
    assert.match(text, /잠시 뒤/, code);
    assert.match(text, /Owner만/, code);
    assert.doesNotMatch(text, /models default/, code);
  }
});
check("사유별 안내: 승인 SHA 설정 문제는 Owner에게 알리게 한다", () => {
  for (const code of ["INSTALL_SHA_MISSING", "INSTALL_SHA_MISMATCH", "SOURCE_INVALID"]) {
    const text = denyMessage("reviewer", code);
    assert.match(text, /ohmyai models status/, code);
    assert.match(text, /Owner만/, code);
    assert.doesNotMatch(text, /models default/, code);
  }
});
check("사유별 안내: 강제 모델 변수와 내부 오류는 각자의 해결을 안내한다", () => {
  const forced = denyMessage("writer", "SUBAGENT_MODEL_FORCED").split("해결:")[1];
  assert.match(forced, /CLAUDE_CODE_SUBAGENT_MODEL_FORCE/);
  assert.doesNotMatch(forced, /models default/);
  const internal = denyMessage("writer", "GUARD_ERROR");
  assert.match(internal, /ohmyai models status/);
  assert.doesNotMatch(internal, /models default/);
});
check("사유별 안내: 모델·강도 사유는 기존처럼 models default를 안내한다", () => {
  for (const code of ["MODEL_MISSING", "MODEL_INHERIT", "MODEL_ALIAS_UNRESOLVED", "MODEL_ALIAS_AMBIGUOUS", "EFFORT_MISSING", "EFFORT_INHERIT", "UNKNOWN_MODEL", "MODEL_DISABLED", "EFFORT_DISABLED", "ROLE_NOT_ALLOWED", "RUNTIME_UNSUPPORTED"]) {
    assert.match(denyMessage("writer", code), /ohmyai models default --role writer --runtime claude --risk/, code);
    assert.match(denyMessage("reviewer", code), /ohmyai models default --role reviewer --runtime claude --grade/, code);
  }
});
check("사유별 안내: 실행 환경 정보 파일이 없으면 코드는 그대로지만 상태 확인을 안내한다", () => {
  const dir = home("no-caps-guide");
  writeRecord(dir, SHA_A, writePolicy(dir, policyOf()));
  const out = judge(dir, WRITER, OK_WRITER);
  assert.equal(reasonCode(out), "RUNTIME_UNSUPPORTED");
  assert.match(out.hookSpecificOutput.permissionDecisionReason, /ohmyai models status/);
  assert.doesNotMatch(out.hookSpecificOutput.permissionDecisionReason, /models default/);
});

// ---------- 건별 Owner 승인 ----------
const GATED = { model: "claude-fx-opus-old", effort: "medium" };
const judgeEvent = (dir, subagent, input, extra = {}, options = {}) => evaluateAgentModelGuard({ ...call(subagent, input), permission_mode: "default", ...extra }, envOf(dir), options);
const askText = out => {
  assert.ok(out, "expected an ask output");
  assert.equal(out.hookSpecificOutput.hookEventName, "PreToolUse");
  assert.equal(out.hookSpecificOutput.permissionDecision, "ask");
  return out.hookSpecificOutput.permissionDecisionReason;
};
const overrideOf = (starts_at, ends_at) => policyOf({
  temporary_overrides: [{
    id: "fx-window", role: "writer", runtime: "claude", risk: "*", ...TUP(GATED.model, GATED.effort),
    starts_at, ends_at, reason: "fixture", approval_ref: "FX-1",
  }],
});
check("건별 승인: 어디에도 없는 허용 모델은 두 역할 모두 확인 창으로 넘긴다", () => {
  const dir = activeHome("gated-ask");
  for (const [agent, role] of [[WRITER, /writer/], [REVIEWER, /reviewer/]]) {
    for (const mode of ["default", "acceptEdits", "auto"]) {
      const text = askText(judgeEvent(dir, agent, GATED, { permission_mode: mode }));
      assert.match(text, role);
      assert.match(text, /claude-fx-opus-old/);
      assert.match(text, /medium/);
      assert.match(text, /이번 1회만/);
      assert.match(text, /비용/);
      assert.doesNotMatch(text, /claude-fx-(opus-new|haiku|fable)/, "정책의 다른 모델은 출력하지 않는다");
    }
  }
});
check("건별 승인: 별칭·환경 변수로 풀린 모델에도 적용한다", () => {
  const dir = activeHome("gated-alias");
  const event = { ...call(WRITER, { model: "opus", effort: "medium" }), permission_mode: "default" };
  askText(evaluateAgentModelGuard(event, envOf(dir, { ANTHROPIC_DEFAULT_OPUS_MODEL: GATED.model })));
});
check("건별 승인: 기본값 모델은 묻지 않고, 그 모델의 다른 허용 강도도 묻지 않는다", () => {
  const dir = activeHome("gated-default");
  assert.equal(judgeEvent(dir, WRITER, OK_WRITER), null);
  assert.equal(judgeEvent(dir, REVIEWER, { model: "claude-fx-opus-new", effort: "medium" }), null);
});
check("건별 승인: 검수 등급에만 있는 모델을 작성 역할이 지정해도 묻지 않는다", () => {
  const dir = activeHome("gated-grade");
  assert.equal(judgeEvent(dir, WRITER, { model: "claude-fx-haiku", effort: "low" }), null);
  // 확인 창을 띄울 수 없는 요청도 정상 모델이면 그대로 통과한다.
  assert.equal(judgeEvent(dir, WRITER, { model: "claude-fx-haiku", effort: "low" }, { agent_id: "a1", permission_mode: undefined }), null);
});
check("건별 승인: 하위 에이전트·부적합 모드·모드 없음은 거부한다", () => {
  const dir = activeHome("gated-deny");
  const cases = [{ agent_id: "agent-1" }, { permission_mode: undefined }, ...["plan", "dontAsk", "bypassPermissions", "other", "", null].map(m => ({ permission_mode: m }))];
  for (const extra of cases) {
    const out = judgeEvent(dir, WRITER, GATED, extra);
    assert.equal(reasonCode(out), "OWNER_APPROVAL_REQUIRED", JSON.stringify(extra));
  }
});
check("건별 승인: 확인 창 조건(모드·하위 에이전트)이 병합 가드와 같다", () => {
  const dir = activeHome("gated-parity");
  // 병합 가드는 모드 → 하위 에이전트 → 병합 대상 순으로 본다. 대상을 비우면, 대상 사유가 나올 때가 앞의 두 조건을 통과한 때다.
  const TARGET_ONLY = askEnvelopeProblem({ permission_mode: "default" }, []);
  assert.match(TARGET_ONLY, /병합 대상/);
  for (const permission_mode of ["default", "acceptEdits", "auto", "plan", "dontAsk", "bypassPermissions", "Default", "", null, undefined, 1, ["default"]]) {
    for (const agent_id of [undefined, null, "", "agent-1", 0, false]) {
      const canAsk = askEnvelopeProblem({ permission_mode, agent_id }, []) === TARGET_ONLY;
      const out = judgeEvent(dir, WRITER, GATED, { permission_mode, agent_id });
      assert.ok(out, "expected a decision");
      assert.equal(out.hookSpecificOutput.permissionDecision, canAsk ? "ask" : "deny", JSON.stringify({ permission_mode, agent_id }));
    }
  }
});
check("건별 승인: 발효 중인 override 모델은 묻지 않고, 만료·시작 전 override는 인정하지 않는다", () => {
  const now = Date.parse("2026-06-15T00:00:00Z");
  const active = activeHome("override-active", { policy: overrideOf("2026-06-01T00:00:00Z", "2026-07-01T00:00:00Z") });
  assert.equal(judgeEvent(active, WRITER, GATED, {}, { now }), null);
  const expired = activeHome("override-expired", { policy: overrideOf("2026-05-01T00:00:00Z", "2026-06-15T00:00:00Z") });
  askText(judgeEvent(expired, WRITER, GATED, {}, { now }));
  const scheduled = activeHome("override-scheduled", { policy: overrideOf("2026-07-01T00:00:00Z", "2026-08-01T00:00:00Z") });
  askText(judgeEvent(scheduled, WRITER, GATED, {}, { now }));
});
check("건별 승인: 정책 위반·불일치는 확인 창으로 바뀌지 않고 그대로 거부한다", () => {
  const dir = activeHome("gated-still-deny");
  assert.equal(reasonCode(judgeEvent(dir, WRITER, { model: GATED.model, effort: "high" })), "ROLE_NOT_ALLOWED");
  assert.equal(reasonCode(judgeEvent(dir, WRITER, { model: "claude-fx-disabled", effort: "low" })), "MODEL_DISABLED");
  const drift = activeHome("gated-drift", { commit: SHA_B });
  assert.equal(reasonCode(judgeEvent(drift, WRITER, GATED)), "APPROVAL_DRIFT");
});
check("건별 승인: 역할 없는 Agent와 정책 미사용 환경은 그대로 통과한다", () => {
  const dir = activeHome("gated-other");
  assert.equal(judgeEvent(dir, "general-purpose", GATED), null);
  assert.equal(evaluateAgentModelGuard({ ...call(WRITER, GATED), permission_mode: "default" }, { HOME: home("gated-unused"), PATH: PATH_ENV }), null);
});

// ---------- 훅 진입점(실제 CLI) ----------
function runHook(dir, event, env = {}) {
  return spawnSync(process.execPath, [ENTRY, "hook", "claude", "PreToolUse"], {
    input: JSON.stringify(event), encoding: "utf8", timeout: 20000,
    env: { HOME: dir, PATH: PATH_ENV, OH_MY_AI_POLICY_APPROVED_SHA: SHA_A, ...env },
  });
}
check("실제 훅 진입점: 위반 writer 호출은 거부 JSON을 낸다", () => {
  const dir = activeHome("entry-deny");
  const r = runHook(dir, call(WRITER, { model: "claude-fx-opus-new", effort: "xhigh", prompt: "x" }));
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout.trim());
  assert.equal(reasonCode(out), "EFFORT_DISABLED");
  assert.equal(out.hookSpecificOutput.hookEventName, "PreToolUse");
  assert.match(out.hookSpecificOutput.permissionDecisionReason, /ohmyai models default --role writer --runtime claude/);
});
check("실제 훅 진입점: 정책 안의 writer 호출은 거부 없이 끝난다", () => {
  const dir = activeHome("entry-allow");
  const r = runHook(dir, call(WRITER, { ...OK_WRITER, prompt: "x" }));
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), "");
});
check("실제 훅 진입점: 건별 승인 대상은 ask JSON, 하위 에이전트 요청은 거부 JSON을 낸다", () => {
  const dir = activeHome("entry-ask");
  const event = { ...call(WRITER, { ...GATED, prompt: "x" }), permission_mode: "default" };
  const asked = runHook(dir, event);
  assert.equal(asked.status, 0, asked.stderr);
  askText(JSON.parse(asked.stdout.trim()));
  const denied = runHook(dir, { ...event, agent_id: "agent-1" });
  assert.equal(denied.status, 0, denied.stderr);
  assert.equal(reasonCode(JSON.parse(denied.stdout.trim())), "OWNER_APPROVAL_REQUIRED");
});
check("실제 훅 진입점: 역할 없는 Agent는 거부 없이 끝난다", () => {
  const dir = activeHome("entry-other");
  const r = runHook(dir, call("general-purpose", { model: "x", effort: "xhigh" }));
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), "");
});
check("실제 훅 진입점: 정책을 설정했는데 파일이 없으면 reviewer 호출을 거부한다", () => {
  const dir = home("entry-missing");
  const r = runHook(dir, call(REVIEWER, OK_WRITER));
  assert.equal(r.status, 0, r.stderr);
  assert.equal(reasonCode(JSON.parse(r.stdout.trim())), "POLICY_MISSING");
});
check("병합 가드 회귀: Bash push to master는 기존 push 가드가 그대로 거부한다", () => {
  const dir = activeHome("regression-push");
  const r = runHook(dir, { tool_name: "Bash", tool_input: { command: "git -C /home/user/wt-rpl142 push origin master" }, cwd: root });
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout.trim());
  assert.equal(out.hookSpecificOutput.permissionDecision, "deny");
  assert.doesNotMatch(out.hookSpecificOutput.permissionDecisionReason, /ohmyai models/);
});
check("병합 가드 회귀: Bash 입력은 Agent 가드 판정과 무관하다", () => {
  const dir = activeHome("regression-bash");
  assert.equal(evaluateAgentModelGuard({ tool_name: "Bash", tool_input: { command: "echo hi", subagent_type: WRITER, model: "x", effort: "xhigh" } }, envOf(dir)), null);
});

// ---------- 시간 ----------
check("판정 시간: 한 판정이 1초 이내다", () => {
  const dir = activeHome("timing");
  let worst = 0;
  for (let i = 0; i < 20; i += 1) {
    const t0 = performance.now();
    judge(dir, WRITER, { model: "opus", effort: "high" });
    worst = Math.max(worst, performance.now() - t0);
  }
  assert.ok(worst < 1000, `worst ${Math.round(worst)}ms`);
});

console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length) {
  console.log(`failed: ${failures.join(" | ")}`);
  process.exit(1);
}
